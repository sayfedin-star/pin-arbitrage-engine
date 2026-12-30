/**
 * tests/275-pr16a-phase1b-envoy-cap-runid-and-batch-cleanup.test.mjs
 *
 * PR-16A Offline Behavioral Suite 3 (`<= 480 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  (1) Stage 0 `runKeywordFleetDispatch` caps Phase 1B at `12` shards across Modes A, B, and C
 *      while preserving Pass-2 `<= 10`, Pass-3 `<= 5`, and active overnight collision `<= 4`.
 *  (2) Stamps `github_run_id` across both normal and zero-task overnight `daily_pulse_manifest` rows,
 *      matching PR-16B Stage 8 `collectPhase1BTelemetry` (`scripts/lib/overnight-digest-queries.mjs`).
 *  (3) `ensurePhase1BWorkBatchesSeeded` atomically purges prior-run incomplete `phase1b_work_batches`
 *      rows for the same `(workspace_id, mode, folder_id)` scope inside the single seeding transaction
 *      while leaving active concurrent runs (`claimed`/`seeding` with `lease_until >= NOW()`), completed
 *      runs, sibling workspaces, and other folders/modes 100% untouched.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { loadDailyPulseManifestSnapshot } from '../scripts/lib/keyword-fleet-manifest.mjs';
import { ensurePhase1BWorkBatchesSeeded } from '../scripts/lib/phase1b-work-batches-sql.mjs';
import { collectPhase1BTelemetry } from '../scripts/lib/overnight-digest-queries.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runPhase1ASerpBatch } from '../scripts/lib/keyword-velocity-pools.mjs';
import { createCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import {
  createMockSql,
  withMockedGlobalFetch,
  okJson,
  TEST_ENCRYPTION_KEY_HEX
} from './helpers/mock-harness.mjs';

const TODAY_UTC = new Date().toISOString().slice(0, 10);

function makeDispatchMockSql({
  remaining = 50_000,
  kwCount = 60,
  manifests = [],
  resumePayload = null,
  overnightHb = null
} = {}) {
  const kws = Array.from({ length: kwCount }, (_, i) => ({
    id: i + 1, keyword: `item ${i}`, effective_serp_top_n: 25, target_pin_count: 25,
    last_crawled_at: null, is_uncrawled: true
  }));
  const savedManifests = new Map();
  const sql = createMockSql((q, vals) => {
    if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 25 }];
    if (/FROM\s+workspace_cookie_pool/i.test(q)) return [];
    if (/FROM\s+keyword_folders\s+kf/i.test(q)) {
      return [{ id: 9, name: 'Burst Folder', workspace_id: 2, serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, workspace_default_serp_top_n: 25 }];
    }
    if (/AS\s+has_active_velocity/i.test(q)) {
      return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true, has_active_campaign_folder: true, has_workspace_keyword: true, has_active_workspace_keyword: true }];
    }
    if (vals.includes('overnight_state') && vals.includes('active_stage') && /^SELECT/i.test(q.trim())) {
      return overnightHb ? [{ payload: overnightHb }] : [];
    }
    if (/SELECT\s+cache_kind,\s*payload\s+FROM\s+trends_cache/i.test(q)) {
      const out = [];
      for (const m of manifests) out.push({ cache_kind: 'daily_pulse_manifest', payload: m });
      if (resumePayload) out.push({ cache_kind: 'daily_pulse_resume_count', payload: resumePayload });
      return out;
    }
    if (/INSERT\s+INTO\s+trends_cache/i.test(q) && vals[0] === 'daily_pulse_manifest') {
      const payload = typeof vals[2] === 'string' ? JSON.parse(vals[2]) : vals[2];
      savedManifests.set(String(vals[1]), payload);
      return [];
    }
    if (/SELECT\s+payload\s+FROM\s+trends_cache/i.test(q)) {
      const fk = vals.find((v) => typeof v === 'string' && savedManifests.has(v));
      return fk ? [{ payload: savedManifests.get(fk) }] : [];
    }
    if (/AS\s+remaining/i.test(q) || /COUNT\(/i.test(q)) return [{ remaining, total: remaining, cnt: remaining }];
    if (/FROM\s+tracked_keywords\s+tk/i.test(q) || /FROM\s+keyword_folder_items/i.test(q)) return kws;
    if (/FROM\s+tracked_keywords/i.test(q)) return [kws[0]];
    return [];
  });
  return { sql, savedManifests };
}

describe('275.1 Stage 0 Phase 1B Envoy 12-Shard Cap Across Modes A/B/C & Preserved Sub-12 Caps', () => {
  it('caps Modes A, B, and C at 12 Phase 1B shards while preserving Pass-2 <= 10, Pass-3 <= 5, and collision <= 4', async () => {
    // Mode A (keyword_sweep)
    const { sql: sqlA } = makeDispatchMockSql({ remaining: 50_000, kwCount: 60 });
    const outA = await runKeywordFleetDispatch({ sql: sqlA, env: { WORKSPACE_ID: '2', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'true' } });
    assert.deepEqual([outA.mode, outA.phase1bTaskCount, outA.laneBudget.maxShards], ['keyword_sweep', 12, 20]);

    // Mode B (pin_partition)
    const { sql: sqlB } = makeDispatchMockSql({ remaining: 12_000, kwCount: 1 });
    const outB = await runKeywordFleetDispatch({ sql: sqlB, env: { WORKSPACE_ID: '2', TARGET_KEYWORD: 'item 0', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' } });
    assert.deepEqual([outB.mode, outB.phase1bTaskCount], ['pin_partition', 12]);

    // Mode C (folder_pin_partition)
    const { sql: sqlC } = makeDispatchMockSql({ remaining: 20_000, kwCount: 25 });
    const outC = await runKeywordFleetDispatch({ sql: sqlC, env: { WORKSPACE_ID: '2', FOLDER_ID: '9', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' } });
    assert.deepEqual([outC.mode, outC.phase1bTaskCount], ['folder_pin_partition', 12]);

    // Preserved Overnight Pass-2 (<= 10) and Pass-3 (<= 5) deferred caps
    const deferredMan = { target_utc_date: TODAY_UTC, trigger_source: 'overnight', scope_key: 'wall:global', transient_deferred_count: 50 };
    const { sql: sqlP2 } = makeDispatchMockSql({
      remaining: 5_000, kwCount: 2, manifests: [deferredMan],
      resumePayload: { resume_count: 1, resume_count_by_scope: { 'wall:global': 1 } }
    });
    const outP2 = await runKeywordFleetDispatch({ sql: sqlP2, env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' } });
    assert.equal(outP2.phase1bTaskCount, 10, 'Overnight Pass-2 deferred cap <= 10 must be preserved');

    const { sql: sqlP3 } = makeDispatchMockSql({
      remaining: 5_000, kwCount: 2, manifests: [deferredMan],
      resumePayload: { resume_count: 2, resume_count_by_scope: { 'wall:global': 2 } }
    });
    const outP3 = await runKeywordFleetDispatch({ sql: sqlP3, env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' } });
    assert.equal(outP3.phase1bTaskCount, 5, 'Overnight Pass-3 deferred cap <= 5 must be preserved');

    // Preserved active overnight collision cap (<= 4) for daytime manual run
    const { sql: sqlColl } = makeDispatchMockSql({
      remaining: 5_000, kwCount: 10,
      overnightHb: { stage: 'creator_sync', workflow: 'crawler-pipeline.yml', workspace_scope: 'all', github_run_id: 'ov-99', expires_at: new Date(Date.now() + 300_000).toISOString() }
    });
    const outColl = await runKeywordFleetDispatch({ sql: sqlColl, env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'manual', ENABLE_SERP_HARVEST: 'false' } });
    assert.ok(outColl.laneBudget.maxShards <= 4 && outColl.phase1bTaskCount <= 4, 'Active overnight collision must still cap manual Phase 1B to <= 4');
  });
});

describe('275.2 Stage 0 github_run_id Stamping (Normal & Zero-Task) & Stage 8 collectPhase1BTelemetry Parity', () => {
  it('stamps github_run_id across normal and zero-task overnight manifests and fences prior runs in collectPhase1BTelemetry', async () => {
    const runIdNorm = '2468013579';
    const runIdZero = '2468013580';

    // 1. Normal overnight dispatch stamps github_run_id
    const { sql: normSql, savedManifests: normMap } = makeDispatchMockSql({ remaining: 1_200, kwCount: 5 });
    const normOut = await runKeywordFleetDispatch({
      sql: normSql,
      env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'true', GITHUB_RUN_ID: runIdNorm }
    });
    const normPayload = normMap.get(normOut.manifestKey);
    assert.equal(normPayload?.github_run_id, runIdNorm);
    const loadedSnap = await loadDailyPulseManifestSnapshot(normSql, normOut.manifestKey);
    assert.equal(loadedSnap?.githubRunId, runIdNorm);

    // 2. Zero-task overnight Pass-2 resume stamps github_run_id on zeroPayload
    const { sql: zeroSql, savedManifests: zeroMap } = makeDispatchMockSql({ remaining: 0, kwCount: 0 });
    const zeroOut = await runKeywordFleetDispatch({
      sql: zeroSql,
      env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false', GITHUB_RUN_ID: runIdZero }
    });
    assert.deepEqual([zeroOut.phase1aTaskCount, zeroOut.phase1bTaskCount], [0, 0]);
    const zeroPayload = zeroMap.get(zeroOut.manifestKey);
    assert.deepEqual([zeroPayload?.zero_tasks, zeroPayload?.github_run_id], [true, runIdZero]);

    // 3. PR-16B Stage 8 collectPhase1BTelemetry fences strictly on github_run_id (ignoring prior train deferrals)
    const stage8Rows = [
      { cache_kind: 'daily_pulse_manifest', filter_key: normOut.manifestKey, payload: normPayload, updated_at: normPayload.created_at },
      {
        cache_kind: 'daily_pulse_manifest',
        filter_key: 'daily-pulse:keyword_sweep:all:prior-train',
        payload: {
          version: 1, mode: 'keyword_sweep', workspace_id: null, target_utc_date: TODAY_UTC,
          trigger_source: 'overnight', scope_key: 'wall:global', github_run_id: '1111111111',
          transient_deferred_count: 999, created_at: normPayload.created_at
        },
        updated_at: normPayload.created_at
      }
    ];
    const digSql = createMockSql((q) => (/FROM\s+public\.trends_cache/i.test(q) ? stage8Rows : []));
    const tel = await collectPhase1BTelemetry(digSql, {
      utcDate: TODAY_UTC, workspaceId: null, githubRunId: runIdNorm, warnings: [],
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' }
    });
    assert.deepEqual([tel.manifest_count, tel.pidgets_deferred, tel.total_transient_deferred], [1, 0, 0]);
  });
});

describe('275.3 ensurePhase1BWorkBatchesSeeded Atomic Scoped Prior-Run Incomplete Cleanup', () => {
  it('atomically purges same-scope incomplete prior runs inside the single seeding tx while preserving live/completed/sibling/other-scope runs', async () => {
    const nowMs = Date.now();
    const mkRow = (run_key, overrides = {}) => ({
      batch_id: Math.floor(Math.random() * 1e9),
      run_key, mode: 'folder_pin_partition', workspace_id: 2, folder_id: 9,
      batch_no: 0, priority_tier: 1, pin_ids: ['900000000001'], status: 'pending',
      lease_token: null, lease_until_ms: null, ...overrides
    });

    const table = [
      // 1. Same scope (ws=2, folder_pin_partition, f=9) incomplete prior run (seeded sentinel + pending + failed) -> MUST PURGE
      mkRow('prior-incomplete', { batch_no: -1, status: 'seeded', pin_ids: [] }),
      mkRow('prior-incomplete', { batch_no: 0, status: 'pending' }),
      mkRow('prior-incomplete', { batch_no: 1, status: 'failed' }),
      // 2. Same scope prior run with expired claimed lease -> MUST PURGE
      mkRow('prior-expired-claim', { batch_no: 0, status: 'claimed', lease_token: 'exp', lease_until_ms: nowMs - 60_000 }),
      // 3. Same scope active concurrent run (claimed, live lease >= NOW) -> MUST SURVIVE
      mkRow('live-concurrent-claimed', { batch_no: -1, status: 'seeded', pin_ids: [] }),
      mkRow('live-concurrent-claimed', { batch_no: 0, status: 'claimed', lease_token: 'live1', lease_until_ms: nowMs + 120_000 }),
      mkRow('live-concurrent-claimed', { batch_no: 1, status: 'pending' }),
      // 4. Same scope active concurrent run (seeding sentinel, live lease >= NOW) -> MUST SURVIVE
      mkRow('live-concurrent-seeding', { batch_no: -1, status: 'seeding', pin_ids: [], lease_token: 'live2', lease_until_ms: nowMs + 60_000 }),
      // 5. Same scope fully completed prior run -> MUST SURVIVE
      mkRow('prior-completed', { batch_no: -1, status: 'seeded', pin_ids: [] }),
      mkRow('prior-completed', { batch_no: 0, status: 'completed' }),
      // 6. Sibling workspace incomplete prior run -> MUST SURVIVE
      mkRow('sibling-ws-incomplete', { workspace_id: 3, batch_no: 0, status: 'pending' }),
      // 7. Same workspace, different folder incomplete prior run -> MUST SURVIVE
      mkRow('other-folder-incomplete', { folder_id: 10, batch_no: 0, status: 'pending' }),
      // 8. Same workspace, different mode incomplete prior run -> MUST SURVIVE
      mkRow('other-mode-incomplete', { mode: 'keyword_sweep', folder_id: null, batch_no: 0, status: 'pending' }),
      // 9. Global scope (workspace_id IS NULL, keyword_sweep, folder_id IS NULL) incomplete prior run -> SURVIVES ws=2 seed, PURGED on global seed
      mkRow('global-incomplete', { workspace_id: null, mode: 'keyword_sweep', folder_id: null, batch_no: 0, status: 'pending' }),
      mkRow('global-live-claimed', { workspace_id: null, mode: 'keyword_sweep', folder_id: null, batch_no: 0, status: 'claimed', lease_token: 'glive', lease_until_ms: nowMs + 120_000 })
    ];

    const isRunIncomplete = (rk) => table.some((r) => r.run_key === rk && ((r.batch_no >= 0 && r.status !== 'completed') || (r.batch_no === -1 && r.status === 'seeding')));
    const isRunLiveLeased = (rk) => table.some((r) => r.run_key === rk && (r.status === 'claimed' || r.status === 'seeding') && r.lease_until_ms !== null && r.lease_until_ms >= nowMs);

    let txCount = 0;
    const txOps = [];
    const baseSql = createMockSql((q, vals) => {
      const trim = q.trim();
      if (/^SELECT\s+status,\s*\(lease_until/i.test(trim)) {
        const s = table.find((r) => r.run_key === vals[0] && r.batch_no === -1);
        return s ? [{ status: s.status, lease_expired: s.lease_until_ms !== null && s.lease_until_ms < nowMs }] : [];
      }
      if (/^INSERT\s+INTO\s+public\.phase1b_work_batches[\s\S]*VALUES/i.test(trim)) {
        const row = mkRow(vals[0], {
          mode: vals[1], workspace_id: vals[2], folder_id: vals[3], batch_no: -1, pin_ids: [],
          status: 'seeding', lease_token: vals[5], lease_until_ms: nowMs + 90_000
        });
        table.push(row);
        return [{ batch_id: row.batch_id, lease_token: row.lease_token }];
      }
      if (/FROM\s+public\.phase1b_work_batches[\s\S]*FOR\s+UPDATE/i.test(trim)) {
        txOps.push('FOR_UPDATE');
        const hit = table.find((r) => r.run_key === vals[0] && r.batch_no === -1 && r.status === 'seeding' && r.lease_token === vals[1]);
        return hit ? [{ batch_id: hit.batch_id }] : [];
      }
      if (/^DELETE\s+FROM\s+public\.phase1b_work_batches\s+wb/i.test(trim)) {
        txOps.push('DELETE_PRIOR');
        const isScoped = /wb\.workspace_id\s+IS\s+NOT\s+NULL/i.test(trim);
        const [wid, mode, fid, curKey] = isScoped ? [vals[0], vals[1], vals[2], vals[3]] : [null, vals[0], vals[1], vals[2]];
        const toDelete = new Set();
        for (const r of table) {
          if (r.workspace_id === wid && r.mode === mode && r.folder_id === fid && r.run_key !== curKey && isRunIncomplete(r.run_key) && !isRunLiveLeased(r.run_key)) {
            toDelete.add(r);
          }
        }
        for (let i = table.length - 1; i >= 0; i--) if (toDelete.has(table[i])) table.splice(i, 1);
        return [];
      }
      if (/^INSERT\s+INTO\s+public\.phase1b_work_batches[\s\S]*jsonb_to_recordset/i.test(trim)) {
        txOps.push('INSERT_BATCHES');
        assert.equal(vals.length, 5, 'INSERT batches must preserve exact 5 bind parameters');
        const rows = JSON.parse(vals[4]);
        for (const b of rows) table.push(mkRow(vals[0], { mode: vals[1], workspace_id: vals[2], folder_id: vals[3], batch_no: b.batch_no, priority_tier: b.priority_tier, pin_ids: b.pin_ids, status: 'pending' }));
        return [];
      }
      if (/^UPDATE\s+public\.phase1b_work_batches\s+SET\s+status\s*=\s*'seeded'/i.test(trim)) {
        txOps.push('UPDATE_SEEDED');
        const s = table.find((r) => r.run_key === vals[0] && r.batch_no === -1 && r.lease_token === vals[1]);
        if (s) { s.status = 'seeded'; s.lease_token = null; s.lease_until_ms = null; }
        return [];
      }
      if (/SELECT[\s\S]*pin_id/i.test(trim) && /FROM\s+/i.test(trim)) {
        return [{ pin_id: '900000000777', priority_tier: 1 }];
      }
      return [];
    });
    const origBegin = baseSql.begin;
    baseSql.begin = async (...args) => { txCount += 1; return origBegin(...args); };

    // 1. Scoped seed (ws=2, folder_pin_partition, f=9)
    const sRes = await ensurePhase1BWorkBatchesSeeded(baseSql, {
      runKey: 'current-scoped-run', mode: 'folder_pin_partition', workspaceId: 2, folderId: 9, workerTotal: 2, hasManifestKey: false
    });
    assert.deepEqual([sRes.seeded, sRes.pinCount, sRes.batchCount, txCount], [true, 1, 1, 1]);
    assert.deepEqual(txOps, ['FOR_UPDATE', 'DELETE_PRIOR', 'INSERT_BATCHES', 'UPDATE_SEEDED'], 'DELETE must run atomically inside single tx between FOR UPDATE and INSERT');
    const scopedDelCall = baseSql.calls.find((c) => /DELETE\s+FROM\s+public\.phase1b_work_batches\s+wb/i.test(c.sql));
    assert.equal(scopedDelCall.inTx, true);
    assert.match(scopedDelCall.sql, /wb\.workspace_id\s+IS\s+NOT\s+NULL\s+AND\s+wb\.workspace_id\s*=/i);

    const remainingRunKeys = new Set(table.map((r) => r.run_key));
    assert.equal(remainingRunKeys.has('prior-incomplete'), false, 'Same-scope incomplete prior run must be purged');
    assert.equal(remainingRunKeys.has('prior-expired-claim'), false, 'Same-scope expired-claim prior run must be purged');
    for (const survivor of [
      'current-scoped-run', 'live-concurrent-claimed', 'live-concurrent-seeding', 'prior-completed',
      'sibling-ws-incomplete', 'other-folder-incomplete', 'other-mode-incomplete', 'global-incomplete', 'global-live-claimed'
    ]) {
      assert.equal(remainingRunKeys.has(survivor), true, `Must preserve ${survivor}`);
    }

    // 2. Global seed (ws=null, keyword_sweep, f=null) purges global-incomplete while keeping global-live-claimed & scoped runs
    txOps.length = 0;
    const gRes = await ensurePhase1BWorkBatchesSeeded(baseSql, {
      runKey: 'current-global-run', mode: 'keyword_sweep', workspaceId: null, folderId: null, workerTotal: 2, hasManifestKey: false
    });
    assert.deepEqual([gRes.seeded, txCount], [true, 2]);
    assert.deepEqual(txOps, ['FOR_UPDATE', 'DELETE_PRIOR', 'INSERT_BATCHES', 'UPDATE_SEEDED']);
    const globalDelCall = baseSql.calls.filter((c) => /DELETE\s+FROM\s+public\.phase1b_work_batches\s+wb/i.test(c.sql))[1];
    assert.match(globalDelCall.sql, /wb\.workspace_id\s+IS\s+NULL/i);
    const afterGlobalKeys = new Set(table.map((r) => r.run_key));
    assert.equal(afterGlobalKeys.has('global-incomplete'), false, 'Global incomplete prior run must be purged');
    assert.equal(afterGlobalKeys.has('global-live-claimed'), true, 'Global active live-leased run must survive');
    assert.equal(afterGlobalKeys.has('other-mode-incomplete'), true, 'Scoped workspace_id=2 run must survive global cleanup');
  });
});

describe('275.4 [P1-1 & P2-1] Mode A Cooldown Deferral Exit Safety & Cross-Shard syncFromDb Claim-Mode Switching', () => {
  it('keeps serpErrorCount=0 / exitCode=0 on Wave-2 auth_only cooldown deferrals and awaits poolSession.syncFromDb across batches', async () => {
    const rawCookie = '_pinterest_sess=pr16aModeADeferCookie_77889900; _auth=1';
    const encCookie = encryptSecret(rawCookie, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const todayTs = `${TODAY_UTC}T01:00:00.000Z`;
    const samplePins = Array.from({ length: 6 }, (_, i) => ({
      type: 'pin', id: `94000000000${i + 1}`, title: `Pin ${i}`, domain: 'demo.example.com',
      link: `https://demo.example.com/${i}`,
      images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/aabbccdd00112233445566778899000${i}.jpg` } },
      aggregated_pin_data: { aggregated_stats: { saves: 100 } }, repin_count: 10
    }));
    const serpResp = { resource_response: { data: { results: samplePins }, bookmark: '-end-' } };

    // [P1-1] runPhase1ASerpBatch + runGlobalKeywordSweepMode with cooling single cookie & already-Guest-crawled rows -> 0 errors, exitCode unset, manifest stamped
    const nowInit = Date.now();
    const coolingSess = createCookiePoolSession({
      workspaceId: 1,
      cookies: [{ id: 1, rawCookie, formattedCookie: rawCookie, cookieHealth: 'valid', isEnabled: true, authCooldownUntilMs: nowInit + 45_000 }],
      nowFn: () => nowInit, checkSharedGuard: false
    });
    const fakeCache = {
      getOrLoad: async () => ({
        workspaceId: 1, wsSettings: { default_serp_top_n: 5, capture_promoted_ads: false },
        resolvedCookie: { workspaceId: 1, cookieId: 1, rawCookie, formattedCookie: rawCookie, hasCookie: true, source: 'workspace:1:pool:1' },
        poolSession: coolingSess, authHooks: coolingSess.getPrimaryAuthHooks(), cookieSource: 'workspace:1:pool:1'
      }),
      flushAll: async () => {}
    };
    const mkP11Sql = () => createMockSql((q, vals) => {
      if (/FROM\s+tracked_keywords\s+tk/i.test(q)) {
        return [{ id: Number(vals[vals.length - 1]) || 601, keyword: 'lamp', category: 'Home', target_pin_count: 5, capture_promoted_ads: false, metadata: {}, last_crawled_at: todayTs, last_guest_crawled_at: todayTs }];
      }
      if (/INSERT\s+INTO\s+workspace_keywords/i.test(q)) return [{ id: Number(vals[1]) || 601 }];
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5, capture_promoted_ads: false }];
      return [];
    });
    const batchRes = await withMockedGlobalFetch(
      async () => okJson(serpResp),
      () => runPhase1ASerpBatch(mkP11Sql(), [601, 602], {
        explicitWorkspaceId: 1, claimMode: 'auth_only', hasEnabledPoolCookie: true,
        shardContextCache: fakeCache, explicitMaxSerpPins: 5
      })
    );
    assert.deepEqual([batchRes.serpErrorCount, batchRes.allFailed, batchRes.authDeferredCount], [0, false, 2]);

    const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
    const prevExitCode = process.exitCode;
    process.env.COOKIE_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY_HEX;
    process.exitCode = undefined;
    try {
      const mKey = 'daily-pulse:keyword_sweep:w1:p11:defer';
      const manifests = new Map([[mKey, { version: 1, mode: 'keyword_sweep', workspace_id: 1, phase1a_auth_deferred_count: 0 }]]);
      let claimedOnce = false, softBlockedWrites = 0;
      const sweepP11Sql = createMockSql((q, vals) => {
        if (/COUNT\(DISTINCT\s+wk\.keyword_id\)::int\s+AS\s+queue_depth/i.test(q)) {
          return [{ workspace_id: 1, queue_depth: 2, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 1, min_target_rps: 1.15 }];
        }
        if (/FOR\s+UPDATE\s+OF\s+wk\s+SKIP\s+LOCKED/i.test(q)) {
          if (claimedOnce) return [];
          claimedOnce = true;
          return [{ workspace_id: 1, keyword_id: 601 }, { workspace_id: 1, keyword_id: 602 }];
        }
        if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5, capture_promoted_ads: false }];
        if (/FROM\s+workspace_cookie_pool/i.test(q)) {
          return [{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: encCookie, auth_cooldown_until: new Date(Date.now() + 45_000).toISOString(), aimd_target_rps: 1.15 }];
        }
        if (/FROM\s+tracked_keywords\s+tk/i.test(q)) {
          return [601, 602].map((id) => ({ id, keyword: `kw ${id}`, category: 'Home', target_pin_count: 5, capture_promoted_ads: false, metadata: {}, last_crawled_at: todayTs, last_guest_crawled_at: todayTs }));
        }
        if (/INSERT\s+INTO\s+workspace_keywords/i.test(q)) return [{ id: Number(vals[1]) }];
        if (/last_crawl_status\s*=\s*'soft_blocked'/i.test(q)) { softBlockedWrites += 1; return []; }
        if (/INSERT\s+INTO\s+trends_cache/i.test(q) && vals[0] === 'daily_pulse_manifest') {
          const patch = typeof vals[2] === 'string' ? JSON.parse(vals[2]) : vals[2];
          const prev = manifests.get(String(vals[1])) || {};
          manifests.set(String(vals[1]), { ...prev, ...patch, phase1a_auth_deferred_count: Number(prev.phase1a_auth_deferred_count || 0) + Number(patch?.phase1a_auth_deferred_count || 0) });
          return [];
        }
        return [];
      });
      await withMockedGlobalFetch(
        async () => okJson(serpResp),
        () => runGlobalKeywordSweepMode({
          sql: sweepP11Sql,
          cfg: { fleetPhase: 'phase1a', workerIndex: 0, workerTotal: 2, workspaceIdInput: 1, enableSerpHarvest: true, rawTargetKeyword: 'all', manifestKey: mKey, targetUtcDate: TODAY_UTC, useWorkStealingQueue: true }
        })
      );
      assert.deepEqual([process.exitCode, softBlockedWrites, manifests.get(mKey)?.phase1a_auth_deferred_count], [undefined, 0, 2]);

      // [P2-1] resolveLiveWorkspaceClaimMode awaits poolSession.syncFromDb between batches: honors sibling DB cooldown extension, then flips to 'dual' once cleared
      const origDateNow = Date.now;
      let fakeNow = origDateNow();
      let dbCooldownUntilIso = new Date(fakeNow + 10_000).toISOString();
      let poolSyncQueries = 0;
      const claimedModes = [];
      let batchStep = 0;
      Date.now = () => fakeNow;
      try {
        const p21Sql = createMockSql((q, vals) => {
          if (/COUNT\(DISTINCT\s+wk\.keyword_id\)::int\s+AS\s+queue_depth/i.test(q)) {
            return [{ workspace_id: 1, queue_depth: 3, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 0, min_target_rps: 1.15 }];
          }
          if (/FOR\s+UPDATE\s+OF\s+wk\s+SKIP\s+LOCKED/i.test(q)) {
            const isGuestFallback = /wk\.last_guest_crawled_at/i.test(q);
            claimedModes.push(isGuestFallback ? 'guest_fallback' : 'dual');
            batchStep += 1;
            if (batchStep === 1) return [{ workspace_id: 1, keyword_id: 701 }];
            if (batchStep === 2) return [{ workspace_id: 1, keyword_id: 702 }];
            if (batchStep === 3) return [{ workspace_id: 1, keyword_id: 703 }];
            return [];
          }
          if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5, capture_promoted_ads: false }];
          if (/FROM\s+workspace_cookie_pool/i.test(q)) {
            if (!/cookie_enc/i.test(q)) poolSyncQueries += 1;
            return [{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: encCookie, auth_cooldown_until: dbCooldownUntilIso, aimd_target_rps: 1.15 }];
          }
          if (/FROM\s+tracked_keywords\s+tk/i.test(q)) {
            const kid = Number(vals[vals.length - 1]) || 701;
            return [{ id: kid, keyword: `kw ${kid}`, category: 'Home', target_pin_count: 5, capture_promoted_ads: false, metadata: {} }];
          }
          if (/INSERT\s+INTO\s+workspace_keywords/i.test(q)) return [{ id: Number(vals[1]) }];
          if (/UPDATE\s+workspace_keywords\s+SET[\s\S]*last_crawl_status\s*=/i.test(q)) {
            if (batchStep === 1) { fakeNow += 15_000; dbCooldownUntilIso = new Date(fakeNow + 60_000).toISOString(); }
            else if (batchStep === 2) { fakeNow += 70_000; dbCooldownUntilIso = null; }
            return [];
          }
          return [];
        });
        await withMockedGlobalFetch(
          async () => okJson(serpResp),
          () => runGlobalKeywordSweepMode({
            sql: p21Sql,
            cfg: { fleetPhase: 'phase1a', workerIndex: 0, workerTotal: 2, workspaceIdInput: 1, enableSerpHarvest: true, rawTargetKeyword: 'all', targetUtcDate: TODAY_UTC, useWorkStealingQueue: true }
          })
        );
        assert.ok(poolSyncQueries >= 2, `Expected >= 2 DB pool sync queries across batches, saw ${poolSyncQueries}`);
        assert.deepEqual(claimedModes.slice(0, 3), ['guest_fallback', 'guest_fallback', 'dual']);
      } finally {
        Date.now = origDateNow;
      }
    } finally {
      process.exitCode = prevExitCode;
      if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
      else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    }
  });
});
