/**
 * tests/58-v6-phase1-intake-and-20worker-fleet.test.mjs
 *
 * Behavioral offline tests locking Phase 1A (Unified Keyword Intake SSOT) and
 * Phase 1B (Mandatory 20-Worker Dynamic Fleet, < 256 KB Matrix & Stage-1 Sharded Expansions).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { MAX_INTAKE_KEYWORDS, INTAKE_BATCH_RETENTION_DAYS, MAX_INTAKE_BATCHES_PER_ROW } from '../src/modules/keywords/intake-helpers.mjs';
import { batchRegisterKeywords } from '../src/modules/keywords/keyword-batch-registration.mjs';
import { stampWorkspaceKeywordsIntakeBatch } from '../src/modules/keywords/intake-rollback.mjs';
import { executeIntakeSerpAndFleetDispatch } from '../src/modules/keywords/intake-dispatch.mjs';
import { planNewbornFleetShards, resolveShardAssignmentForWorker } from '../src/modules/newborn/fleet-work-units.mjs';
import { getKeywordsIntakeModalHtml } from '../src/ui/keywords/keywords-intake-modal.mjs';
import { getKeywordsClientIntakeMembers } from '../src/ui/keywords/keywords-client-intake.mjs';
import { getTaxonomyStudioClientMembers } from '../src/ui/shared/taxonomy-studio-client.mjs';
import { getNewbornClientBasketJs } from '../src/ui/newborn/newborn-client-basket.mjs';
import { getNewbornSettingsAndModalsHtml } from '../src/ui/newborn/newborn-settings-and-modals.mjs';
import { resolveOptionAShardCount, shouldUseCompactMatrix, serializeFleetMatrixJson, COMPACT_MATRIX_BYTE_THRESHOLD } from '../scripts/lib/fleet-matrix.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { enforceCompactNewbornMatrix } from '../scripts/lib/newborn-fleet-dispatch-tasks.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { runCreatorFleetDispatch } from '../scripts/creator-fleet.mjs';
import { computeDynamicShardPlan, buildHarvestManifestSnapshotKey, saveHarvestManifestSnapshot, loadHarvestManifestSnapshot } from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch, createMockFetchRouter } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const GH_ENV = { GITHUB_TOKEN: 'ghp_test_intake_token_123456', GITHUB_REPOSITORY: 'owner/pae-repo', GITHUB_REF: 'main' };
const NO_GH_ENV = { GITHUB_TOKEN: '', GITHUB_PAT: '' };

function createIntakeMockSql(opts = {}) {
  let nextKwId = 100;
  const trackedSet = new Set((opts.alreadyTrackedTerms || []).map((t) => t.toLowerCase()));
  return createMockSql((q, vals) => {
    if (/\bAS\s+owned\b/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z', pin_id: '123456789012' }];
    if (/FROM\s+workspaces\b/i.test(q)) return [{ id: 1, name: 'Default' }];
    if (/FROM\s+workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
    if (/FROM\s+newborn_settings\b/i.test(q)) return [{ workspace_id: 1, settings_json: {} }];
    if (/FROM\s+keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Autumn Decor', serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, serp_top_n: 25, pin_graph_rules: {}, metadata: {} }];
    if (/INSERT\s+INTO\s+tracked_keywords\b/i.test(q)) { const raw = vals.find((v) => typeof v === 'string' && v.trim().startsWith('[')); return (raw ? JSON.parse(raw) : []).map((x) => ({ id: nextKwId++, keyword: x.keyword, canonical_keyword: null, category: x.category || 'General' })); }
    if (/\bAS\s+lower_keyword\b/i.test(q)) return Array.from(trackedSet).map((kw, i) => ({ id: 50 + i, keyword: kw, lower_keyword: kw, canonical_keyword: kw.replace(/\s+/g, '-') }));
    if (/FROM\s+workspace_keywords\b/i.test(q)) { const arr = vals.find((v) => Array.isArray(v)); return arr ? arr.map((id) => ({ keyword_id: Number(id), id: Number(id) })) : [{ keyword_id: Number(vals[0]) || 11, id: Number(vals[0]) || 11 }]; }
    if (/INSERT\s+INTO\s+newborn_runs\b/i.test(q)) return [{ id: 901, workspace_id: 1, run_type: 'discovery', status: 'queued', execution_mode: 'fleet', shards_total: 20 }];
    if (/SELECT\s+id,\s*expanded_term,\s*folder_id,\s*country\s+FROM\s+keyword_expansions/i.test(q)) return [{ id: 301, expanded_term: 'terracotta planter', folder_id: 7, country: 'US' }];
    if (/UPDATE\s+keyword_expansions\b/i.test(q)) return [{ id: 301 }];
    if (/FROM\s+workspace_newborn_pins\s+wnp\s+(LEFT\s+)?JOIN\s+universal_master_pins\s+ump/i.test(q)) return [{ workspace_id: 1, pin_id: '123456789012', stage: 'staged', folder_id: 7, seed_query: opts.candidateSeedQuery ?? 'untracked lamp', title: 'Ceramic Lamp', save_count: 45, repin_count: 12, visual_annotations: ['Ceramic Lamp'], metadata: {}, crossover_blueprint: {}, missing_in_master: false }];
    if (/INSERT\s+INTO\s+campaign_tracked_pins\b/i.test(q)) return [{ pin_id: '123456789012', folder_id: 7 }];
    if (/INSERT\s+INTO\s+keyword_folder_items\b/i.test(q)) return [{ folder_id: 7, keyword_id: 11 }];
    if (/SELECT\b/i.test(q) && /\bpin_id\b/i.test(q) && JSON.stringify(vals).includes('123456789012')) return [{ pin_id: '123456789012', owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    return [];
  });
}

function createStatefulIntakeDb() {
  let nextKwId = 100; let nextRunId = 901;
  const st = {
    tk: new Map([[50, { id: 50, keyword: 'existing oak', canonical_keyword: 'existing-oak', category: 'General', metadata: { intake_ws_1: { country: 'GB', run_expansion: true, intake_batch_id: 'other_batch' } } }]]),
    wk: new Map([[50, { keyword_id: 50, is_active: false, metadata: { intake_batch_id: 'other_batch', intake_batches: { other_batch: { created_at: '2026-12-10T00:00:00.000Z', run_expansion: true } } } }]]),
    kfi: new Map([[50, { folder_id: 7, keyword_id: 50, is_active: false, serp_top_n: 15 }]]),
    nbRuns: new Map()
  };
  const jArr = (vals) => JSON.parse(vals.find((v) => typeof v === 'string' && v.trim().startsWith('[')) || '[]');
  const sql = createMockSql((q, vals) => {
    if (/FROM\s+workspaces\b/i.test(q)) return [{ id: 1, name: 'Default' }];
    if (/FROM\s+workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
    if (/FROM\s+newborn_settings\b/i.test(q)) return [{ workspace_id: 1, settings_json: {} }];
    if (/FROM\s+keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Autumn Decor', serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, serp_top_n: 25, pin_graph_rules: {}, metadata: {} }];
    if (/SELECT\s+id,\s*keyword,\s*canonical_keyword,\s*category,\s*metadata\s+FROM\s+tracked_keywords/i.test(q)) {
      const [terms, slugs] = [new Set(vals[0] || []), new Set(vals[2] || [])];
      return [...st.tk.values()].filter((r) => terms.has(r.keyword) || slugs.has(r.canonical_keyword)).map((r) => structuredClone(r));
    }
    if (/INSERT\s+INTO\s+tracked_keywords/i.test(q)) return jArr(vals).map((x) => { const row = { id: nextKwId++, keyword: x.keyword, canonical_keyword: x.keyword.replace(/\s+/g, '-'), category: x.category || 'General', metadata: {} }; st.tk.set(row.id, structuredClone(row)); return { ...row, was_inserted: true }; });
    if (/SELECT\s+keyword_id,\s*is_active,\s*metadata\s+FROM\s+workspace_keywords/i.test(q)) return (vals[1] || []).filter((id) => st.wk.has(id)).map((id) => structuredClone(st.wk.get(id)));
    if (/SELECT\s+keyword_id,\s*is_active,\s*serp_top_n\s+FROM\s+keyword_folder_items/i.test(q)) return (vals[2] || []).filter((id) => st.kfi.has(id)).map((id) => structuredClone(st.kfi.get(id)));
    if (/INSERT\s+INTO\s+workspace_keywords/i.test(q)) {
      const pStr = vals.find((v) => typeof v === 'string' && v.includes('intake_batches'));
      const pObj = pStr ? JSON.parse(pStr) : null;
      return (vals.find(Array.isArray) || []).map((id) => {
        const had = st.wk.has(id); const prev = had ? st.wk.get(id) : { keyword_id: id, is_active: true, metadata: {} };
        st.wk.set(id, { keyword_id: id, is_active: true, metadata: pObj ? { ...prev.metadata, intake_batch_id: pObj.intake_batch_id, intake_batches: { ...(prev.metadata?.intake_batches || {}), ...pObj.intake_batches } } : prev.metadata });
        return { keyword_id: id, was_inserted: !had };
      });
    }
    if (/UPDATE\s+tracked_keywords[\s\S]*jsonb_build_object\s*\(\s*'batches'/i.test(q)) {
      const wsPatch = JSON.parse(vals.find((v) => typeof v === 'string' && v.includes('intake_batch_id')) || '{}');
      for (const id of (vals.at(-1) || [])) if (st.tk.has(id)) st.tk.get(id).metadata[vals[1]] = { ...(st.tk.get(id).metadata[vals[1]] || {}), ...wsPatch };
      return [];
    }
    if (/INSERT\s+INTO\s+keyword_folder_items/i.test(q)) {
      const topN = /serp_top_n/i.test(q) ? Number(vals[2]) : null;
      return (vals.find(Array.isArray) || []).map((id) => { const had = st.kfi.has(id); st.kfi.set(id, { folder_id: 7, keyword_id: id, is_active: true, serp_top_n: topN ?? (had ? st.kfi.get(id).serp_top_n : null) }); return { keyword_id: id, was_inserted: !had }; });
    }
    if (/INSERT\s+INTO\s+newborn_runs/i.test(q)) { const run = { id: nextRunId++, workspace_id: 1, run_type: 'discovery', status: 'queued', execution_mode: 'fleet', shards_total: 20, github_run_id: null }; st.nbRuns.set(run.id, run); return [structuredClone(run)]; }
    if (/UPDATE\s+newborn_runs[\s\S]*status\s*=\s*'failed'/i.test(q)) { const rid = Number(vals.find((v) => typeof v === 'number' && st.nbRuns.has(v))); if (st.nbRuns.has(rid)) st.nbRuns.get(rid).status = 'failed'; return []; }
    if (/DELETE\s+FROM\s+newborn_runs/i.test(q)) { st.nbRuns.delete(Number(vals[0])); return []; }
    if (/DELETE\s+FROM\s+keyword_folder_items/i.test(q)) { for (const id of (vals[2] || [])) st.kfi.delete(id); return []; }
    if (/UPDATE\s+keyword_folder_items\s+AS\s+kfi/i.test(q)) { for (const r of jArr(vals)) if (st.kfi.has(r.keyword_id)) Object.assign(st.kfi.get(r.keyword_id), { is_active: r.is_active, serp_top_n: r.serp_top_n }); return []; }
    if (/DELETE\s+FROM\s+workspace_keywords/i.test(q)) { for (const id of (vals[1] || [])) st.wk.delete(id); return []; }
    if (/WITH\s+target_rows\s+AS[\s\S]*UPDATE\s+workspace_keywords\s+AS\s+wk/i.test(q)) {
      for (const p of jArr(vals)) {
        const cur = st.wk.get(p.keyword_id); if (!cur) continue;
        if (cur.metadata?.intake_batches) delete cur.metadata.intake_batches[vals[0]];
        if (cur.metadata?.intake_batch_id === vals[0]) { cur.is_active = p.prior_is_active; if (p.prior_batch_id) cur.metadata.intake_batch_id = p.prior_batch_id; else delete cur.metadata.intake_batch_id; }
      }
      return [];
    }
    if (/UPDATE\s+tracked_keywords\s+AS\s+tk/i.test(q)) { for (const x of jArr(vals)) if (st.tk.has(x.id)) st.tk.get(x.id).metadata[vals[0]] = x.prior_ws_meta; return []; }
    if (/UPDATE\s+tracked_keywords[\s\S]*THEN\s+metadata\s*-/i.test(q)) { for (const id of (vals.find(Array.isArray) || [])) if (st.tk.has(id)) delete st.tk.get(id).metadata[vals[0]]; return []; }
    if (/DELETE\s+FROM\s+tracked_keywords\s+tk/i.test(q)) { for (const id of (vals[0] || [])) if (!st.wk.has(id) && !st.kfi.has(id)) st.tk.delete(id); return []; }
    return [];
  });
  return { sql, st };
}

function makeGhFetchRouter({ kwStatus = 204, newbornStatus = 204 } = {}) {
  const mk = (st, msg) => () => new Response(st === 204 ? null : msg, { status: st });
  return createMockFetchRouter([
    { match: /\/actions\/workflows\/keyword-intelligence-velocity\.yml\/dispatches/, handler: mk(kwStatus, 'gh kw err') },
    { match: /\/actions\/workflows\/newborn-hunter\.yml\/dispatches/, handler: mk(newbornStatus, 'gh nb err') }
  ]);
}

describe('58. V6 Phase 1A (Unified Intake SSOT) & Phase 1B (20-Worker Fleets)', () => {
  it('1. enforces 1..500 intake cap, default pipeline flags, and pre-flight 503 before DB mutations', async () => {
    assert.deepEqual([MAX_INTAKE_KEYWORDS, INTAKE_BATCH_RETENTION_DAYS, MAX_INTAKE_BATCHES_PER_ROW], [500, 7, 16]);

    const sqlNoTok = createIntakeMockSql();
    const appNoTok = await createPooledTestApp({ sql: sqlNoTok, env: NO_GH_ENV });
    try {
      assert.equal((await appNoTok.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: [] } })).statusCode, 400);
      assert.equal((await appNoTok.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: ['oak bench'] } })).statusCode, 400);
      assert.equal((await appNoTok.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: Array.from({ length: 501 }, (_, i) => `kw ${i + 1}`), folder_id: 7 } })).statusCode, 400);
      const r503 = await appNoTok.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: ['oak bench'], folder_id: 7 } });
      assert.deepEqual([r503.statusCode, r503.json().error], [503, 'GITHUB_TOKEN_MISSING']);
      assert.equal(sqlNoTok.calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(c.sql)).length, 0);
    } finally { await appNoTok.close(); }

    const sql500 = createIntakeMockSql();
    const app500 = await createPooledTestApp({ sql: sql500, env: GH_ENV });
    try {
      await withMockedGlobalFetch(makeGhFetchRouter(), async () => {
        const res = await app500.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: Array.from({ length: 500 }, (_, i) => `niche term ${i + 1}`), folder_id: 7 } });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.deepEqual([body.keywords.length, body.expansions_summary.enabled, body.serp_results[0].dispatched, body.newborn_run.ok, body.newborn_run.execution_mode, 'related_pins_status' in body], [500, true, true, true, 'fleet', false]);
        assert.ok(sql500.calls.some((c) => /INSERT\s+INTO\s+workspace_keywords[\s\S]*ON\s+CONFLICT\s*\(workspace_id,\s*keyword_id\)\s+DO\s+UPDATE\s+SET[\s\S]*is_active\s*=\s*TRUE/i.test(c.sql)));
      });
    } finally { await app500.close(); }
  });

  it('2. consolidates all 6 backend intake entrypoints while keeping linking & 0-untracked promotions token-free', async () => {
    const fetchOk = makeGhFetchRouter();
    const sqlOk = createIntakeMockSql();
    const sqlFree = createIntakeMockSql({ alreadyTrackedTerms: ['ceramic lamp'], candidateSeedQuery: 'ceramic lamp' });
    const sqlUntracked = createIntakeMockSql({ alreadyTrackedTerms: [], candidateSeedQuery: 'brand new term' });
    const [appOk, appFree, appUntracked] = [
      await createPooledTestApp({ sql: sqlOk, env: GH_ENV }),
      await createPooledTestApp({ sql: sqlFree, env: NO_GH_ENV }),
      await createPooledTestApp({ sql: sqlUntracked, env: NO_GH_ENV })
    ];
    try {
      await withMockedGlobalFetch(fetchOk, async () => {
        // Retired POST /api/keywords returns 405 Method Not Allowed (GET/DELETE remain mounted on /api/keywords); canonical POST /api/keywords/intake rejects missing campaign (400 CAMPAIGN_REQUIRED)
        const rRetiredLegacy = await appOk.inject({ method: 'POST', url: '/api/keywords', headers: AUTH_HDR, payload: { keyword: 'ceramic bowl', folder_id: 7 } });
        assert.equal(rRetiredLegacy.statusCode, 405);
        const rLegacy400 = await appOk.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keyword: 'ceramic bowl' } });
        assert.deepEqual([rLegacy400.statusCode, rLegacy400.json().code], [400, 'CAMPAIGN_REQUIRED']);
        const rLegacy = await appOk.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keyword: 'ceramic bowl', folder_id: 7 } });
        assert.deepEqual([rLegacy.statusCode, rLegacy.json().folder_id, rLegacy.json().keywords[0].keyword], [200, 7, 'ceramic bowl']);
        assert.equal(sqlOk.calls.filter((c) => /INSERT\s+INTO\s+keyword_folder_items/i.test(c.sql)).length, 1);

        // POST /api/folders/7/items: raw keywords[] -> intake vs keyword_ids/keyword_id -> token-free linking
        const rFolderKw = await appOk.inject({ method: 'POST', url: '/api/folders/7/items', headers: AUTH_HDR, payload: { keywords: ['linen throw'] } });
        assert.deepEqual([rFolderKw.statusCode, rFolderKw.json().folder_id, rFolderKw.json().added_count], [200, 7, 1]);
        assert.equal((await appFree.inject({ method: 'POST', url: '/api/folders/7/items', headers: AUTH_HDR, payload: { keyword_ids: [11] } })).statusCode, 200);
        assert.equal((await appFree.inject({ method: 'POST', url: '/api/folders/7/items', headers: AUTH_HDR, payload: { keyword_id: 12 } })).statusCode, 200);

        // POST /api/keywords/sync unknown slug -> 400 CAMPAIGN_REQUIRED without folder_id; links folder_id when provided; 501 batch -> 400
        assert.equal((await appOk.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { slug: 'rustic-vase' } })).statusCode, 400);
        const kfiBeforeSync = sqlOk.calls.filter((c) => /INSERT\s+INTO\s+keyword_folder_items/i.test(c.sql)).length;
        const rSync = await appOk.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { slug: 'rustic-vase', folder_id: 7 } });
        assert.deepEqual([rSync.statusCode, rSync.json().queued, rSync.json().dispatched, rSync.json().keyword, rSync.json().folder_id], [202, true, true, 'rustic vase', 7]);
        assert.equal(sqlOk.calls.filter((c) => /INSERT\s+INTO\s+keyword_folder_items/i.test(c.sql)).length, kfiBeforeSync + 1);
        assert.equal((await appOk.inject({ method: 'POST', url: '/api/keywords/sync', headers: AUTH_HDR, payload: { keyword_ids: Array.from({ length: 501 }, (_, i) => i + 1) } })).statusCode, 400);

        // POST /api/keywords/expansions/route: tracked_keyword enforces 400 CAMPAIGN_REQUIRED then 503 preflight-before-mutate vs dismissed token-free
        assert.equal((await appUntracked.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: AUTH_HDR, payload: { expansion_ids: [301], routing_status: 'tracked_keyword' } })).statusCode, 400);
        assert.equal((await appUntracked.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: AUTH_HDR, payload: { expansion_ids: [301], routing_status: 'tracked_keyword', folder_id: 7 } })).statusCode, 503);
        assert.equal(sqlUntracked.calls.filter((c) => /UPDATE\s+keyword_expansions/i.test(c.sql)).length, 0);
        assert.equal((await appFree.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: AUTH_HDR, payload: { expansion_ids: [301], routing_status: 'dismissed' } })).statusCode, 200);
        assert.equal((await appOk.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: AUTH_HDR, payload: { expansion_ids: [301], routing_status: 'tracked_keyword', folder_id: 7 } })).statusCode, 200);
        assert.ok(sqlOk.calls.some((c) => /UPDATE\s+keyword_expansions/i.test(c.sql)));

        // POST /api/newborn/promote & POST /api/folders/7/tracked-pins: untracked -> 503 preflight; 0-untracked -> token-free 200
        assert.equal((await appUntracked.inject({ method: 'POST', url: '/api/newborn/promote', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], folder_id: 7, promote_top_annotation_as_keyword: true, keyword: 'brand new term' } })).statusCode, 503);
        assert.equal((await appUntracked.inject({ method: 'POST', url: '/api/folders/7/tracked-pins', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], source_type: 'newborn' } })).statusCode, 503);
        assert.equal(sqlUntracked.calls.filter((c) => /INSERT\s+INTO\s+campaign_tracked_pins/i.test(c.sql)).length, 0);

        const reqsBeforePromOk = fetchOk.requests.length;
        assert.equal((await appOk.inject({ method: 'POST', url: '/api/newborn/promote', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], folder_id: 7, promote_top_annotation_as_keyword: true, keyword: 'brand new term' } })).statusCode, 200);
        assert.equal((await appOk.inject({ method: 'POST', url: '/api/folders/7/tracked-pins', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], source_type: 'newborn' } })).statusCode, 200);
        assert.ok(fetchOk.requests.length > reqsBeforePromOk);

        const reqsBeforeFree = fetchOk.requests.length;
        assert.equal((await appFree.inject({ method: 'POST', url: '/api/newborn/promote', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], folder_id: 7 } })).statusCode, 200);
        assert.equal((await appFree.inject({ method: 'POST', url: '/api/folders/7/tracked-pins', headers: AUTH_HDR, payload: { pin_ids: ['123456789012'], source_type: 'newborn' } })).statusCode, 200);
        assert.equal(fetchOk.requests.length, reqsBeforeFree);
      });
    } finally { await Promise.all([appOk.close(), appFree.close(), appUntracked.close()]); }
  });

  it('3. locks P1-01 partial dispatch preservation, P1-02 surgical mixed-batch rollback & 7d/max-16 pruning', async () => {
    // P1-01A: Chained SERP -> Newborn: kw=204 OK stages waiting_for_serp without dispatching newborn-hunter.yml at intake
    const dbPart = createStatefulIntakeDb();
    const appPart = await createPooledTestApp({ sql: dbPart.sql, env: GH_ENV });
    try {
      const chainedRouter = makeGhFetchRouter({ kwStatus: 204, newbornStatus: 503 });
      await withMockedGlobalFetch(chainedRouter, async () => {
        const res = await appPart.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: ['existing oak', 'velvet chair'], folder_id: 7, serp_top_n: 40 } });
        assert.equal(res.statusCode, 200);
        assert.deepEqual([res.json().newborn_run.chained, res.json().newborn_run.status], [true, 'waiting_for_serp']);
        assert.equal(chainedRouter.requests.filter((r) => r.url.includes('newborn-hunter.yml')).length, 0, 'Chained intake must defer newborn-hunter.yml until SERP finishes');
        assert.equal(dbPart.st.tk.size, 2, 'Committed tracked_keywords preserved on chained SERP dispatch');
        assert.equal(dbPart.st.wk.get(100)?.is_active, true);
        assert.equal(dbPart.st.kfi.get(100)?.serp_top_n, 40);
        const liveBatchId = dbPart.st.wk.get(100)?.metadata?.intake_batch_id;
        assert.ok(liveBatchId && dbPart.st.wk.get(50)?.metadata?.intake_batches?.[liveBatchId] && dbPart.st.wk.get(50)?.metadata?.intake_batches?.other_batch);
        assert.equal(dbPart.sql.calls.filter((c) => /DELETE\s+FROM\s+(tracked_keywords|workspace_keywords|keyword_folder_items|newborn_runs)/i.test(c.sql)).length, 0);
      });
      // P1-01B: vice versa (newbornWorkflowDispatched=true, keyword workflow fails 503) -> 0 rollback + partial_dispatch
      const revDelta = { batchId: 'b_rev', workspaceId: 1, targetFolderId: 7, newlyInsertedTrackedKeywordIds: [100], newlyInsertedWorkspaceKeywordIds: [100], newlyInsertedFolderItemKeywordIds: [100], priorWorkspaceKeywords: [], priorFolderItems: [], priorTrackedKeywords: [] };
      await withMockedGlobalFetch(makeGhFetchRouter({ kwStatus: 503 }), async () => {
        await assert.rejects(
          () => executeIntakeSerpAndFleetDispatch(dbPart.sql, { useFleetDispatch: true, runExpansion: true, runSerp: true, registeredKeywords: [{ id: 100, keyword: 'velvet chair' }], batchDelta: revDelta, dispatchState: { keywordWorkflowDispatched: false, newbornWorkflowDispatched: true }, folderRow: null, folderId: 7, wid: 1, effectiveSerpTopN: 25, intakeBatchId: 'b_rev', workspaceSettings: {}, settingsBundle: {}, relatedPinsStatus: { enabled: false }, capsuleMode: 'smart_compound', options: { env: GH_ENV }, expansionSummary: {} }),
          (e) => e.status === 503 && e.partial_dispatch === true && e.failed_pipeline === 'keyword_fleet' && e.dispatched_pipelines?.[0] === 'newborn_fleet'
        );
        assert.equal(dbPart.st.tk.has(100), true, 'Reverse partial dispatch must not roll back committed batch');
      });
    } finally { await appPart.close(); }

    // P1-02: Total dispatch failure (0 workflows dispatched on 503) -> surgical mixed-batch rollback
    const [dbTotKw, dbTotNb] = [createStatefulIntakeDb(), createStatefulIntakeDb()];
    const [appTotKw, appTotNb] = [await createPooledTestApp({ sql: dbTotKw.sql, env: GH_ENV }), await createPooledTestApp({ sql: dbTotNb.sql, env: GH_ENV })];
    try {
      await withMockedGlobalFetch(makeGhFetchRouter({ kwStatus: 503 }), async () => {
        const res = await appTotKw.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: ['existing oak', 'fresh cedar'], folder_id: 7, serp_top_n: 40 } });
        assert.deepEqual([res.statusCode, res.json().error], [503, 'GITHUB_DISPATCH_FAILED']);
        assert.deepEqual([[...dbTotKw.st.tk.keys()], [...dbTotKw.st.wk.keys()], [...dbTotKw.st.kfi.keys()]], [[50], [50], [50]]);
        assert.deepEqual([dbTotKw.st.kfi.get(50).is_active, dbTotKw.st.kfi.get(50).serp_top_n, dbTotKw.st.wk.get(50).is_active, dbTotKw.st.wk.get(50).metadata.intake_batch_id], [false, 15, false, 'other_batch']);
        assert.deepEqual(Object.keys(dbTotKw.st.wk.get(50).metadata.intake_batches), ['other_batch']);
        assert.equal(dbTotKw.st.tk.get(50).metadata.intake_ws_1.intake_batch_id, 'other_batch');
      });
      await withMockedGlobalFetch(makeGhFetchRouter({ newbornStatus: 503 }), async () => {
        const res = await appTotNb.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR, payload: { keywords: ['existing oak', 'cedar tray'], folder_id: 7, serp_top_n: 40, run_serp: false, run_expansion: false, extract_newborn_pins: true } });
        assert.deepEqual([res.statusCode, res.json().error], [503, 'GITHUB_DISPATCH_FAILED']);
        assert.deepEqual([dbTotNb.st.nbRuns.size, [...dbTotNb.st.tk.keys()], dbTotNb.st.kfi.get(50).is_active, dbTotNb.st.kfi.get(50).serp_top_n], [0, [50], false, 15]);
      });
    } finally { await Promise.all([appTotKw.close(), appTotNb.close()]); }

    const sqlPrune = createIntakeMockSql();
    await batchRegisterKeywords(sqlPrune, { keywords: ['brass sconce'], workspaceId: 1, intakeBatchId: 'intake_ws_1_abc_1234', intakeBatchMeta: { country: 'US' } });
    const wkReg = sqlPrune.calls.find((c) => /INSERT\s+INTO\s+workspace_keywords/i.test(c.sql));
    await stampWorkspaceKeywordsIntakeBatch(sqlPrune, { workspaceId: 1, keywordIds: [101], intakeBatchId: 'intake_ws_1_xyz_5678', batchEntry: { created_at: new Date().toISOString() } });
    const wkStamp = sqlPrune.calls.find((c) => /UPDATE\s+workspace_keywords[\s\S]*jsonb_each/i.test(c.sql));
    assert.ok(wkReg.values.includes(7) && wkReg.values.includes(16) && wkStamp.values.includes(7) && wkStamp.values.includes(16));
    const sqlRet = createMockSql((q) => (/RETURNING/i.test(q) ? [{ keyword_id: 1, id: 1 }] : []));
    const retSum = await runTelemetryRetentionPruner(sqlRet, { maxBatchesPerTable: 1 });
    assert.deepEqual([retSum.workspace_keywords_intake_batches, retSum.tracked_keywords_intake_meta], [1, 1]);
    assert.ok(sqlRet.calls.some((c) => /UPDATE\s+workspace_keywords[\s\S]*intake_batches/i.test(c.sql) && c.values.includes(7) && c.values.includes(16)));
    assert.ok(sqlRet.calls.some((c) => /UPDATE\s+tracked_keywords/i.test(c.sql) && /\^intake_ws_\[1-9\]\[0-9\]\*\$/i.test(c.sql) && c.values.includes(7)));
  });

  it('4. verifies non-header UI callers (no Ungrouped option in Keywords intake, Taxonomy Studio -> intake, Discovery Studio reset)', async () => {
    const intakeModalHtml = getKeywordsIntakeModalHtml();
    assert.equal(/Ungrouped \(Workspace-Level\)/i.test(intakeModalHtml), false, 'Keywords intake modal must remove Ungrouped option');
    assert.match(intakeModalHtml, /Create a campaign \(\+ New\)/i);
    assert.equal(/Ungrouped/i.test(getNewbornSettingsAndModalsHtml()), false, 'Discovery Studio modals must remove Ungrouped mode/option');

    const posted = [];
    const mockFetch = async (url, init = {}) => {
      posted.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ success: true, keywords: [{ id: 1 }] }) };
    };

    const kwCtx = vm.runInNewContext(`({
      activeFolderId: null, isIntakeModalOpen: false, intakeSubmitting: false, intakeExpansionCandidates: [],
      appSettings: { default_serp_top_n: 25, pin_graph_rules: { min_repins: 1500 }, extraction_targets: {} },
      intakeForm: { keywordsText: '', folder_id: '9', country: 'US', serp_top_n: 25, trackingMode: 'newborn_only', run_expansion: false, extract_newborn_pins: false, enable_related_pins: false, surfaces: {} },
      getApiUrl: (p) => p, showToast: () => {}, fetchKeywords: async () => {}, fetchFolders: async () => {},
      ${getKeywordsClientIntakeMembers()}
    })`, { window: { apiFetch: mockFetch }, fetch: mockFetch, URLSearchParams });
    kwCtx.openIntakeModal('coastal kitchen');
    assert.deepEqual([kwCtx.intakeForm.folder_id, kwCtx.intakeForm.trackingMode, kwCtx.intakeForm.run_expansion, kwCtx.intakeForm.extract_newborn_pins], ['', 'newborn_and_serp', true, true]);
    await kwCtx.submitKeywordIntake();
    assert.equal(posted.length, 0, 'P1-11: unset folder_id must block submit before POST');
    kwCtx.intakeForm.folder_id = '9';
    await kwCtx.submitKeywordIntake();
    assert.deepEqual([posted[0].url, posted[0].body.folder_id, posted[0].body.run_serp, posted[0].body.extract_newborn_pins], ['/api/keywords/intake', 9, true, true]);

    const taxToasts = [];
    const taxCtx = vm.runInNewContext(`({
      activeFolderId: null, taxStudioTargetFolderId: '', folders: [{ id: 14, name: 'Living Room' }],
      decodeText: (s) => String(s || ''), getApiUrl: (p) => p, showToast: (msg, type) => taxToasts.push({ msg, type }),
      ${getTaxonomyStudioClientMembers({ context: 'keyword' })}
    })`, { window: { apiFetch: mockFetch }, fetch: mockFetch, URLSearchParams, taxToasts });
    await taxCtx.taxStudioTrackTerm('boho rug');
    await taxCtx.taxStudioAddToCampaign('boho rug');
    assert.equal(posted.length, 2, 'P2-04: unset activeFolderId & taxStudioTargetFolderId must not fall back to folders[0]');
    assert.equal(taxToasts.at(-1)?.type, 'warning');
    taxCtx.taxStudioTargetFolderId = '14';
    await taxCtx.taxStudioAddToCampaign('boho rug');
    assert.deepEqual(posted[1], { url: '/api/keywords/intake', method: 'POST', body: { keywords: ['boho rug'], folder_id: null } });
    assert.deepEqual(posted[2], { url: '/api/keywords/intake', method: 'POST', body: { keywords: ['boho rug'], folder_id: 14 } });

    const nbCtx = vm.runInNewContext(`({
      clusterBasket: ['rattan mirror'], selectedClusterKeywords: [], foldersList: [{ id: 7, name: 'Decor' }],
      scopedFolderId: null, activeCluster: null, huntInput: 'rattan mirror', selectedCountry: 'US', capsuleMode: 'smart_compound',
      workspaceSettings: { default_serp_top_n: 25, execution_mode: 'fleet', extraction_targets: {} },
      basketCampaignModalOpen: false, isSubmittingBasketCampaign: false, campaignModalKeywords: [],
      basketCampaignForm: { mode: 'ungrouped', existingFolderId: '', newName: '', serpTopN: 25, trackTopNDaily: false, extractNewbornPins: false, surfaces: null },
      decodeText: (s) => String(s || ''), toast: () => {},
      apiJson: async (url, init) => { await mockFetch(url, init); return { data: { success: true } }; },
      ${getNewbornClientBasketJs()}
    })`, { mockFetch, window: {} });
    nbCtx.openBasketCampaignModal();
    assert.deepEqual([nbCtx.basketCampaignForm.mode, nbCtx.basketCampaignForm.existingFolderId, nbCtx.basketCampaignForm.trackTopNDaily, nbCtx.basketCampaignForm.extractNewbornPins], ['existing', '7', true, true]);
    await nbCtx.submitBasketToCampaign();
    assert.deepEqual([posted[3].url, posted[3].body.folder_id, posted[3].body.run_serp, posted[3].body.extract_newborn_pins], ['/api/keywords/intake', 7, true, true]);
  });

  it('5. scales all 5 fleets dynamically across 1..20 workers (including Taxonomy fanout)', async () => {
    const dynEnv = { DYNAMIC_SHARD_SIZING: 'true' };
    assert.deepEqual([
      resolveOptionAShardCount({ workload: 0, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }),
      resolveOptionAShardCount({ workload: 500, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }),
      resolveOptionAShardCount({ workload: 1000, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }),
      resolveOptionAShardCount({ workload: 12000, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }),
      resolveOptionAShardCount({ workload: 55000, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true })
    ], [0, 1, 2, 4, 20]);

    const makeSingleKwSql = (existingPins) => createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5 }];
      if (/has_workspace_keyword/i.test(q)) return [{ linked_count: 0, has_workspace_keyword: true, has_active_workspace_keyword: true }];
      if (/FROM\s+tracked_keywords/i.test(q)) return [{ id: 42, keyword: 'mini lamp', target_pin_count: 5 }];
      if (/COUNT/i.test(q)) return [{ cnt: existingPins, total: existingPins, total_count: existingPins }];
      return [];
    });
    assert.equal((await runKeywordFleetDispatch({ sql: makeSingleKwSql(0), env: { TARGET_KEYWORD: 'mini lamp', WORKSPACE_ID: '1', MAX_SERP_PINS: '5', RUN_KEYWORD_EXPANSION: 'false', ...dynEnv } })).taskCount, 1);
    assert.equal((await runKeywordFleetDispatch({ sql: makeSingleKwSql(12000), env: { TARGET_KEYWORD: 'mini lamp', WORKSPACE_ID: '1', MAX_SERP_PINS: '25', RUN_KEYWORD_EXPANSION: 'false', ...dynEnv } })).taskCount, 20);

    const nbPlanSingle = planNewbornFleetShards({ runType: 'discovery', keywords: ['ceramic mug'] });
    assert.deepEqual([nbPlanSingle.effectiveShards, nbPlanSingle.strategy, nbPlanSingle.units.length], [7, 'multi_dimensional', 7]);
    for (let w = 0; w < 7; w++) assert.equal(resolveShardAssignmentForWorker(nbPlanSingle, w, 7).empty, false);
    const nbPlan20 = planNewbornFleetShards({ runType: 'discovery', keywords: ['ceramic mug', 'linen lamp', 'oak shelf', 'brass vase'] });
    assert.equal(nbPlan20.effectiveShards, 20);
    const nbPlan1 = planNewbornFleetShards({
      runType: 'discovery', keywords: ['ceramic mug'],
      settingsOverrides: { discovery: { surfaces: { pin_serp_capsules: { enabled: true, target_pins: 10 }, ideas_feeds: { enabled: false }, fresh_boards: { enabled: false }, board_feed: { enabled: false }, board_more_ideas: { enabled: false } } } }
    });
    assert.equal(nbPlan1.effectiveShards, 1);

    const envKeys = ['WORKSPACE_ID', 'FOLDER_ID', 'TARGET_PIN_ID', 'GITHUB_OUTPUT', 'SHARD_INDEX', 'SHARD_TOTAL'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const savedArgv = process.argv.slice();
    try {
      process.argv = ['node', 'cluster-intelligence.mjs'];
      const runCluster = async (jobMode, seedCount, candCount = 0) => {
        Object.assign(process.env, { WORKSPACE_ID: '', FOLDER_ID: '', GITHUB_OUTPUT: '', TARGET_PIN_ID: Array.from({ length: seedCount }, (_, i) => String(100000000000 + i)).join(',') });
        const mockSql = createMockSql((q) => (/COUNT\(DISTINCT\s+cgn\.candidate_pin_id\)/i.test(q) ? [{ cnt: candCount }] : []));
        return runClusterIntelligenceMain({ getSql: () => mockSql, sql: mockSql, noRetrySql: mockSql, sqlWithRetry: (fn) => fn(), enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }), buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id })), jobMode });
      };
      assert.deepEqual([(await runCluster('plan-crawl', 3)).shardCount, (await runCluster('plan-crawl', 25)).shardCount], [3, 20]);
      assert.deepEqual([(await runCluster('plan-enrich', 2, 1)).enrichShardCount, (await runCluster('plan-enrich', 2, 1500)).enrichShardCount, (await runCluster('plan-enrich', 2, 12000)).enrichShardCount], [1, 2, 20]);

      Object.assign(process.env, { TARGET_PIN_ID: '100000000001', SHARD_INDEX: '3', SHARD_TOTAL: '20' });
      const enrichCalls = [];
      const enrichSql = createMockSql(() => []);
      await runClusterIntelligenceMain({ getSql: () => enrichSql, sql: enrichSql, noRetrySql: enrichSql, sqlWithRetry: (fn) => fn(), enrichCandidatesWithPinMetrics: async (seedId, _h, _c, o) => { enrichCalls.push({ seedId, w: o.workerIndex, t: o.workerTotal }); return { enrichedRows: [] }; }, buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id })), jobMode: 'enrich' });
      assert.deepEqual(enrichCalls, [{ seedId: '100000000001', w: 3, t: 20 }]);
      assert.ok(enrichSql.calls.some((c) => /candidate_pin_id/i.test(c.sql) && /hashtext/i.test(c.sql)));
    } finally {
      process.argv = savedArgv;
      for (const k of envKeys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }

    const creatorSql = createMockSql((q) => (/FROM\s+competitor_profiles/i.test(q) ? [{ id: 88, username: 'studio_ceramic', total_pins: 400 }] : []));
    const cr1 = await runCreatorFleetDispatch({ sql: creatorSql, env: { TARGET_ACCOUNT: 'studio_ceramic', CRAWL_MODE: 'pulse_only', WORKSPACE_ID: '1', ...dynEnv }, pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }) });
    const cr20 = await runCreatorFleetDispatch({ sql: creatorSql, env: { TARGET_ACCOUNT: 'studio_ceramic', CRAWL_MODE: 'sharded_boards', WORKSPACE_ID: '1', ...dynEnv }, pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }) });
    const creators45 = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, username: `creator_${i + 1}`, total_pins: 50 }));
    const cr45Sql = createMockSql((q) => (/FROM\s+competitor_profiles/i.test(q) ? creators45 : [{ total: 0, cnt: 0 }]));
    const cr45 = await runCreatorFleetDispatch({ sql: cr45Sql, env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', ...dynEnv }, pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }) });
    assert.deepEqual([cr1.taskCount, cr20.taskCount, cr45.taskCount, cr45.matrixTasks.every((t) => t.compact_matrix === true)], [1, 5, 1, true]);

    assert.deepEqual([
      computeDynamicShardPlan(0).shardCount, computeDynamicShardPlan(1).shardCount,
      computeDynamicShardPlan(150).shardCount,
      computeDynamicShardPlan(1200).shardCount, computeDynamicShardPlan(1200, { triggerSource: 'fanout' }).shardCount
    ], [0, 1, 2, 12, 6]);
    let snapRow = null;
    const taxSnapSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) { const raw = vals[3]?.value ?? vals[3]; snapRow = typeof raw === 'string' ? JSON.parse(raw) : raw; return []; }
      return /FROM trends_cache/i.test(q) && snapRow ? [{ payload: snapRow }] : [];
    });
    const taxKey = buildHarvestManifestSnapshotKey({ mode: 'scheduled_due', country: 'US' });
    const taxSaved = await saveHarvestManifestSnapshot(taxSnapSql, { key: taxKey, items: [{ slug: 'a', term: 'alpha' }, { slug: 'b', term: 'beta' }], country: 'US' });
    assert.deepEqual([taxSaved.saved, taxSaved.count, (await loadHarvestManifestSnapshot(taxSnapSql, { key: taxKey, country: 'US', required: true })).length], [true, 2, 2]);
  });

  it('6. switches to compact < 256 KB matrix mode (> 40 items or >= 96 KiB) across Keyword & Newborn fleets', async () => {
    assert.equal(COMPACT_MATRIX_BYTE_THRESHOLD, 96 * 1024);
    assert.deepEqual([shouldUseCompactMatrix({ itemCount: 40 }), shouldUseCompactMatrix({ itemCount: 41 }), shouldUseCompactMatrix({ matrixTasks: [{ blob: 'x'.repeat(COMPACT_MATRIX_BYTE_THRESHOLD) }] })], [false, true, true]);
    assert.throws(() => serializeFleetMatrixJson([{ blob: 'x'.repeat(256 * 1024) }]), RangeError);

    const kwRows45 = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, keyword: `decor term ${i + 1}`, target_pin_count: 25, effective_serp_top_n: 25 }));
    const sql45 = createMockSql((q) => (/FROM\s+workspace_settings/i.test(q) ? [{ workspace_id: 1, default_serp_top_n: 25 }] : (/FROM\s+(tracked|workspace)_keywords/i.test(q) ? kwRows45 : [{ total: 0, cnt: 0 }])));
    const res45 = await runKeywordFleetDispatch({ sql: sql45, env: { TARGET_KEYWORD: 'all', WORKSPACE_ID: '1', DYNAMIC_SHARD_SIZING: 'true' } });
    // PR-13 linear Phase-1B sizing: 45*25*1.5 = 1688 pins -> ceil(1688/150) = 12 shards (no divisor-of-20 snap)
    assert.equal(res45.taskCount, 12);
    assert.ok(res45.matrixTasks.every((t) => t.compact_matrix === true && t.serp_keyword_ids === '' && !('keyword_ids' in t) && t.expansion_keyword_ids === ''));
    assert.ok(Buffer.byteLength(JSON.stringify(res45.matrixTasks), 'utf8') < 256 * 1024);

    const compactNb = enforceCompactNewbornMatrix(Array.from({ length: 20 }, (_, i) => ({ mode: 'discovery', worker_index: i, worker_total: 20, query: 'q'.repeat(13000), boards: '', pin_ids: '', slice_inputs: false })));
    assert.equal(compactNb.compacted, true);
    assert.ok(compactNb.matrixTasks.every((t) => t.slice_inputs === true && t.query === ''));
    assert.ok(Buffer.byteLength(compactNb.matrixJson, 'utf8') < 256 * 1024);
  });

  it('7. partitions 100% of Stage-1 expansions on SERP-empty/paused runs and dispatches 0-SERP daily velocity', async () => {
    const batch6 = Array.from({ length: 6 }, (_, i) => ({ id: 201 + i, keyword: `seed ${i + 1}`, target_pin_count: 25, effective_serp_top_n: 25, metadata: { intake_ws_1: { country: 'US', run_expansion: true } } }));
    const sqlA = createMockSql((q) => (/FROM\s+workspace_settings/i.test(q) ? [{ workspace_id: 1, default_serp_top_n: 25 }] : (/intake_batch_id/i.test(q) ? batch6 : [{ total: 0, cnt: 0 }])));
    const modeARes = await runKeywordFleetDispatch({ sql: sqlA, env: { INTAKE_BATCH_ID: 'intake_ws_1_exp_0001', WORKSPACE_ID: '1', ENABLE_SERP_HARVEST: 'false', DYNAMIC_SHARD_SIZING: 'true' } });
    assert.deepEqual(modeARes.phase1aMatrixTasks.flatMap((t) => (t.expansion_keyword_ids ? t.expansion_keyword_ids.split(',').map(Number) : [])).sort((a, b) => a - b), [201, 202, 203, 204, 205, 206]);
    assert.ok(modeARes.phase1aMatrixTasks.every((t) => t.enable_serp_harvest === false && t.serp_keyword_ids === '' && t.run_expansion === true));

    const sqlC = createMockSql((q) => (/FROM\s+workspace_settings/i.test(q) ? [{ workspace_id: 1, default_serp_top_n: 25 }] : (/FROM\s+keyword_folders/i.test(q) ? [{ id: 7, workspace_id: 1, name: 'Paused SERP Camp', serp_crawl_enabled: false, velocity_tracking_enabled: false, serp_top_n: 25, workspace_default_serp_top_n: 25, metadata: {} }] : (/intake_batch_id/i.test(q) ? batch6.slice(0, 5) : [{ total: 0, cnt: 0 }]))));
    const modeCRes = await runKeywordFleetDispatch({ sql: sqlC, env: { FOLDER_ID: '7', INTAKE_BATCH_ID: 'intake_ws_1_exp_0002', WORKSPACE_ID: '1', DYNAMIC_SHARD_SIZING: 'true' } });
    assert.deepEqual(modeCRes.phase1aMatrixTasks.flatMap((t) => (t.expansion_keyword_ids ? t.expansion_keyword_ids.split(',').map(Number) : [])).sort((a, b) => a - b), [201, 202, 203, 204, 205]);
    assert.ok(modeCRes.phase1aMatrixTasks.every((t) => t.enable_serp_harvest === false && t.serp_keyword_ids === ''));

    const expFetch = createMockFetchRouter([{ match: /AdvancedTypeaheadResource/, json: { resource_response: { data: { items: [{ query: 'ceramic bowl ideas' }] } } } }, { match: /InterestResource|ideas|trends\.pinterest\.com/, status: 404, json: {} }]);
    await withMockedGlobalFetch(expFetch, async () => {
      const sqlWA = createMockSql((q) => (/FROM\s+tracked_keywords/i.test(q) ? [{ id: 201, keyword: 'ceramic bowl', metadata: {}, wk_metadata: {} }] : (/INSERT\s+INTO\s+keyword_expansions/i.test(q) ? [{ id: 1 }] : [])));
      await runGlobalKeywordSweepMode({ sql: sqlWA, cfg: { workerIndex: 0, workerTotal: 1, workspaceIdInput: 1, enableSerpHarvest: false, hasExplicitKeywordIdsEnv: true, hasExplicitAllKeywordIdsEnv: true, serpKeywordIdsInput: [], velocityKeywordIdsInput: [], allKeywordIdsInput: [], runExpansion: true, expansionKeywordIdsInput: [201], expansionCountry: 'US', scopedKeywordsEnv: true, intakeBatchId: 'intake_ws_1_exp_0001' } });
      assert.ok(sqlWA.calls.some((c) => /INSERT\s+INTO\s+keyword_expansions/i.test(c.sql)));
      const sqlWC = createMockSql((q) => (/FROM\s+keyword_folders/i.test(q) ? [{ id: 7, name: 'Paused SERP', serp_crawl_enabled: false, velocity_tracking_enabled: false, workspace_id: 1 }] : (/FROM\s+tracked_keywords/i.test(q) ? [{ id: 202, keyword: 'linen pillow', metadata: {}, wk_metadata: {} }] : (/INSERT\s+INTO\s+keyword_expansions/i.test(q) ? [{ id: 2 }] : []))));
      await runFolderPinPartitionMode({ sql: sqlWC, cfg: { workerIndex: 0, workerTotal: 1, folderIdInput: 7, workspaceIdInput: 1, enableSerpHarvest: false, keywordIdsInput: [], allKeywordIdsInput: [], allSerpKeywordIdsInput: [], runExpansion: true, expansionKeywordIdsInput: [202], expansionCountry: 'US', scopedKeywordsEnv: true, intakeBatchId: 'intake_ws_1_exp_0002' } });
      assert.ok(sqlWC.calls.some((c) => /INSERT\s+INTO\s+keyword_expansions/i.test(c.sql)));
    });

    const sqlZeroSerp = createMockSql((q) => (/FROM\s+workspace_settings/i.test(q) ? [{ workspace_id: 1, default_serp_top_n: 25 }] : (/SELECT\s+COUNT\s*\(/i.test(q) && /FROM\s+campaign_tracked_pins\b/i.test(q) ? [{ remaining: 1500, total: 1500, cnt: 1500 }] : (/SELECT\s+COUNT\s*\(/i.test(q) ? [{ total: 0, cnt: 0 }] : []))));
    const zeroSerpRes = await runKeywordFleetDispatch({ sql: sqlZeroSerp, env: { TARGET_KEYWORD: 'all', WORKSPACE_ID: '1', DYNAMIC_SHARD_SIZING: 'true' } });
    assert.equal(zeroSerpRes.taskCount, 10);
    assert.ok(zeroSerpRes.matrixTasks.every((t) => t.enable_serp_harvest === false && t.keywords_count === 0 && t.due_velocity_pins_count === 1500));
  });
});
