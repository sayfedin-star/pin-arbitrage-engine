/**
 * tests/266-pr15-aimd-brownout-and-lease-fairness.test.mjs
 *
 * PR-15 Behavioral Regression Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 * - 266.1 (`AIS-RT-07B` & `RT-NEW-03`): 0-SubPlan set-based lease queue SQL contract & 18-folder WS1===WSN multi-batch fairness
 * - 266.2 (`RT-NEW-02`): 60-request `5500ms` brownout at `curRps=1.0` & `0.25` preserves `backoffStrikeCount > 0` & recovers cleanly
 * - 266.3 (`RT-NEW-11`, `RT-NEW-15`, `RT-NEW-19`): Settings UI `>= 2.0` SSOT parity, `www_auth` `3500ms` concurrency gate, strict coercion
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AIMD_RPS_POLICY,
  parseStrictFiniteNumber,
  normalizeManualShardsPerCookie,
  computeAutoAdaptiveShardsPerCookie,
  resolveEffectiveZoneAShardCap,
  shouldWarnManualShardCapAntiBan
} from '../src/lib/cookie-runtime-policy.mjs';
import {
  computePerWorkerPacingRps,
  recordSlotLatencyAndCheckStepDown,
  evaluateAimdSuccessProposal,
  evaluateAimd429Proposal,
  createCookieFleetPacer
} from '../src/modules/workspaces/cookie-fleet-pacer.mjs';
import { createCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { getSettingsClientConstantsAndDefaultsJs } from '../src/ui/settings/settings-client-helpers.mjs';
import { claimPhase1AKeywordLeaseBatch } from '../scripts/lib/keyword-velocity-lease-queue.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const VALID_COOKIE = '_pinterest_sess=pr15AimdBrownoutToken_0123456789abcdef; _auth=1';
const AimdCtor = globalPinterestAimdController.constructor;

/** Deterministic signed 32-bit FNV-1a stand-in for PG `hashtext(text)` in offline set-based CTE simulation. */
function pgHashTextSim(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

/** Faithful relational simulator of the 0-SubPlan `claimPhase1AKeywordLeaseBatch` CTE pipeline. */
function simulateZeroSubPlanClaim({
  workspaceKeywords,
  folderItems,
  folders,
  workspaceIds,
  batchSize = 12,
  staleBeforeIso = null,
  excludePairs = new Set(),
  nowIso = '2026-12-28T12:00:00.000Z'
}) {
  const wids = new Set(workspaceIds);
  const nowMs = Date.parse(nowIso);
  const staleMs = staleBeforeIso ? Date.parse(staleBeforeIso) : null;
  const folderMap = new Map(folders.map((f) => [`${f.workspace_id}:${f.id}`, f]));

  // 1. kw_folder_agg AS MATERIALIZED
  const kwFolderAgg = new Map();
  for (const kfi of folderItems) {
    if (!wids.has(kfi.workspace_id)) continue;
    const kf = folderMap.get(`${kfi.workspace_id}:${kfi.folder_id}`);
    if (!kf) continue;
    const key = `${kfi.workspace_id}:${kfi.keyword_id}`;
    const prev = kwFolderAgg.get(key) || { active_min_folder_id: null, has_any_folder: true };
    const serpEnabled = kf.serp_crawl_enabled !== false;
    if (kfi.is_active && serpEnabled) {
      prev.active_min_folder_id = prev.active_min_folder_id === null
        ? kfi.folder_id
        : Math.min(prev.active_min_folder_id, kfi.folder_id);
    }
    kwFolderAgg.set(key, prev);
  }

  // 2. active_serp_wk
  const activeSerpWk = [];
  for (const wk of workspaceKeywords) {
    if (!wk.is_active || !wids.has(wk.workspace_id)) continue;
    const key = `${wk.workspace_id}:${wk.keyword_id}`;
    const kfa = kwFolderAgg.get(key);
    if (kfa && kfa.active_min_folder_id === null) continue;
    const primaryFolderId = kfa ? kfa.active_min_folder_id : 0;
    const isLeased = Boolean(wk.crawl_lease_until && Date.parse(wk.crawl_lease_until) >= nowMs);
    const isExcluded = excludePairs.has(key);
    const isFresh = Boolean(
      staleMs !== null &&
      wk.last_crawled_at &&
      Date.parse(wk.last_crawled_at) >= staleMs &&
      (wk.last_crawl_status || 'pending') === 'ok'
    );
    activeSerpWk.push({ ...wk, primary_folder_id: primaryFolderId, is_leased: isLeased, is_excluded: isExcluded, is_fresh: isFresh });
  }

  // 3. progressed_wk -> folder_progressed_count per (workspace_id, primary_folder_id)
  const progressedCounts = new Map();
  for (const a of activeSerpWk) {
    const bKey = `${a.workspace_id}:${a.primary_folder_id}`;
    if (a.is_leased || a.is_excluded || a.is_fresh) {
      progressedCounts.set(bKey, (progressedCounts.get(bKey) || 0) + 1);
    }
  }

  // 4. eligible + ranked (PARTITION BY workspace_id, primary_folder_id, stale_day)
  const eligible = activeSerpWk
    .filter((a) => !a.is_leased && !a.is_excluded && !a.is_fresh)
    .map((a) => ({
      ...a,
      folder_progressed_count: progressedCounts.get(`${a.workspace_id}:${a.primary_folder_id}`) || 0,
      stale_day: a.last_crawled_at ? a.last_crawled_at.slice(0, 10) : null
    }));

  const partitions = new Map();
  for (const row of eligible) {
    const pKey = `${row.workspace_id}:${row.primary_folder_id}:${row.stale_day ?? 'NULL'}`;
    if (!partitions.has(pKey)) partitions.set(pKey, []);
    partitions.get(pKey).push(row);
  }
  const ranked = [];
  for (const part of partitions.values()) {
    part.sort((a, b) => {
      if (a.last_crawled_at === null && b.last_crawled_at !== null) return -1;
      if (a.last_crawled_at !== null && b.last_crawled_at === null) return 1;
      if (a.last_crawled_at && b.last_crawled_at && a.last_crawled_at !== b.last_crawled_at) {
        return Date.parse(a.last_crawled_at) - Date.parse(b.last_crawled_at);
      }
      return a.keyword_id - b.keyword_id;
    });
    part.forEach((row, idx) => {
      const folderRn = idx + 1;
      ranked.push({ ...row, folder_rn: folderRn, effective_round: row.folder_progressed_count + folderRn });
    });
  }

  // 5. claimed ORDER BY stale_day ASC NULLS FIRST, effective_round ASC, folder_rn ASC, hashtext(...), ws, folder, kw
  ranked.sort((a, b) => {
    if (a.stale_day === null && b.stale_day !== null) return -1;
    if (a.stale_day !== null && b.stale_day === null) return 1;
    if (a.stale_day !== b.stale_day) return a.stale_day < b.stale_day ? -1 : 1;
    if (a.effective_round !== b.effective_round) return a.effective_round - b.effective_round;
    if (a.folder_rn !== b.folder_rn) return a.folder_rn - b.folder_rn;
    const ha = pgHashTextSim(`${a.workspace_id}:${a.primary_folder_id}:${a.effective_round}`);
    const hb = pgHashTextSim(`${b.workspace_id}:${b.primary_folder_id}:${b.effective_round}`);
    if (ha !== hb) return ha - hb;
    if (a.workspace_id !== b.workspace_id) return a.workspace_id - b.workspace_id;
    if (a.primary_folder_id !== b.primary_folder_id) return a.primary_folder_id - b.primary_folder_id;
    return a.keyword_id - b.keyword_id;
  });

  return ranked.slice(0, batchSize);
}

function createCasSessionHarness({ aimdTargetRps, backoffStrikeCount = 2 }) {
  const row = {
    id: 11,
    workspace_id: 7,
    is_enabled: true,
    cookie_health: 'valid',
    cookie_checked_at: '2026-12-28T00:00:00.000Z',
    auth_cooldown_until: null,
    aimd_target_rps: aimdTargetRps,
    aimd_generation: 5,
    backoff_strike_count: backoffStrikeCount
  };
  let casWrites = 0;
  const sql = createMockSql((q, vals) => {
    if (/UPDATE\s+workspace_cookie_pool[\s\S]*aimd_generation\s*=\s*aimd_generation\s*\+\s*1/i.test(q)) {
      casWrites += 1;
      const expectedGen = Number(vals[vals.length - 1]);
      if (row.aimd_generation !== expectedGen) return [];
      row.aimd_target_rps = Number(vals[0]);
      row.backoff_strike_count = Number(vals[1]);
      row.aimd_generation = expectedGen + 1;
      return [{ ...row }];
    }
    if (/SELECT[\s\S]*FROM\s+workspace_cookie_pool/i.test(q)) return [{ ...row }];
    return [];
  });
  const session = createCookiePoolSession(sql, 7, {
    cookies: [{
      id: 11, label: 'BrownoutCookie', rawCookie: VALID_COOKIE, isEnabled: true, cookieHealth: 'valid',
      aimdTargetRps, aimdGeneration: 5, backoffStrikeCount
    }],
    fleetPacing: { enabled: true, activeShards: 2, safeRpsPerCookie: aimdTargetRps },
    nowFn: () => 1_760_000_000_000,
    randomFn: () => 0
  });
  return { session, row, getCasWrites: () => casWrites };
}

describe('266.1 [AIS-RT-07B & RT-NEW-03] 0-SubPlan Set-Based Lease Queue & Multi-Batch >12 Folder WS1===WSN Fairness', () => {
  it('emits 0-SubPlan set-based CTE SQL with kw_folder_agg, LEFT JOIN UNNEST, effective_round, hashtext, and 0 LIMIT inside ranked', async () => {
    const captured = [];
    const mockSql = createMockSql((sqlText, values) => {
      captured.push({ sql: sqlText, values });
      return [];
    });

    await claimPhase1AKeywordLeaseBatch(mockSql, {
      workspaceIds: [1, 2],
      leaseToken: '11111111-1111-4111-8111-111111111111',
      batchSize: 12,
      staleBeforeIso: '2026-12-28T00:00:00.000Z',
      excludeWorkspaceIds: [1, 1, 2],
      excludeKeywordIds: [101, 101, 202]
    });
    await claimPhase1AKeywordLeaseBatch(mockSql, {
      workspaceIds: [1],
      leaseToken: '22222222-2222-4222-8222-222222222222',
      batchSize: 12
    });

    assert.equal(captured.length, 2);
    const withEx = captured[0];
    assert.match(withEx.sql, /kw_folder_agg\s+AS\s+MATERIALIZED/i);
    assert.match(withEx.sql, /MIN\(kfi\.folder_id\)\s+FILTER\s*\([\s\S]*serp_crawl_enabled[\s\S]*\)\s+AS\s+active_min_folder_id/i);
    assert.match(withEx.sql, /TRUE\s+AS\s+has_any_folder/i);
    assert.match(withEx.sql, /LEFT\s+JOIN\s+kw_folder_agg\s+kfa/i);
    assert.match(withEx.sql, /LEFT\s+JOIN\s+UNNEST\(/i);
    assert.match(withEx.sql, /AS\s+folder_progressed_count/i);
    assert.match(withEx.sql, /PARTITION\s+BY\s+e\.workspace_id,\s*e\.primary_folder_id,\s*DATE_TRUNC\('day',\s*e\.last_crawled_at\s+AT\s+TIME\s+ZONE\s+'UTC'\)/i);
    assert.match(withEx.sql, /AS\s+effective_round/i);
    assert.match(withEx.sql, /ORDER\s+BY[\s\S]*r\.stale_day\s+ASC\s+NULLS\s+FIRST,\s*r\.effective_round\s+ASC,\s*r\.folder_rn\s+ASC,\s*hashtext\(r\.workspace_id::text\s*\|\|\s*':'\s*\|\|\s*r\.primary_folder_id::text\s*\|\|\s*':'\s*\|\|\s*r\.effective_round::text\)\s+ASC/i);
    assert.match(withEx.sql, /FOR\s+UPDATE\s+OF\s+wk\s+SKIP\s+LOCKED/i);

    // Zero SubPlans: no NOT EXISTS, no correlated SELECT MIN(kfi.folder_id), zero LIMIT inside ranked
    assert.equal(/\bNOT\s+EXISTS\b/i.test(withEx.sql), false);
    assert.equal(/\bEXISTS\s*\(/i.test(withEx.sql), false);
    assert.equal(/\(\s*SELECT\s+MIN\(kfi\.folder_id\)/i.test(withEx.sql), false);
    const rankedBlock = withEx.sql.match(/ranked\s+AS\s*\(([\s\S]*?)\),\s*claimed\s+AS/i)?.[1] || '';
    assert.equal(/\bLIMIT\b/i.test(rankedBlock), false);

    // Duplicate excluded (1,101) pair deduplicated before UNNEST, preserving tests/253 parameter positions
    assert.deepEqual(withEx.values.slice(0, 5), [[1, 2], '2026-12-28T00:00:00.000Z', [1, 2], [101, 202], 12]);
    assert.equal(/UNNEST\(/i.test(captured[1].sql), false, 'Without excludes, UNNEST join must be omitted');
  });

  it('serves all 18 folders across WS1 (1..12) and WS2 (13..18) in 2 batches of 12 with WS1===WSN parity and clean cross-stale_day interleaving', () => {
    const folders = [
      ...Array.from({ length: 12 }, (_, i) => ({ id: i + 1, workspace_id: 1, serp_crawl_enabled: true })),
      ...Array.from({ length: 6 }, (_, i) => ({ id: 13 + i, workspace_id: 2, serp_crawl_enabled: true })),
      { id: 99, workspace_id: 1, serp_crawl_enabled: false }
    ];
    const workspaceKeywords = [];
    const folderItems = [];
    let nextKw = 1000;
    for (const f of folders.filter((x) => x.serp_crawl_enabled)) {
      for (let k = 0; k < 3; k++) {
        const kid = nextKw++;
        workspaceKeywords.push({ workspace_id: f.workspace_id, keyword_id: kid, is_active: true, last_crawled_at: null, last_crawl_status: 'pending', crawl_lease_until: null });
        folderItems.push({ workspace_id: f.workspace_id, folder_id: f.id, keyword_id: kid, is_active: true });
      }
    }
    // Paused-only keyword must NEVER be claimed
    workspaceKeywords.push({ workspace_id: 1, keyword_id: 9999, is_active: true, last_crawled_at: null, last_crawl_status: 'pending', crawl_lease_until: null });
    folderItems.push({ workspace_id: 1, folder_id: 99, keyword_id: 9999, is_active: true });

    const staleBeforeIso = '2026-12-28T00:00:00.000Z';
    const b1 = simulateZeroSubPlanClaim({ workspaceKeywords, folderItems, folders, workspaceIds: [1, 2], batchSize: 12, staleBeforeIso });
    assert.equal(b1.length, 12);
    assert.equal(b1.some((r) => r.keyword_id === 9999), false, 'Paused-only keyword must be excluded');
    const b1Folders = new Set(b1.map((r) => `${r.workspace_id}:${r.primary_folder_id}`));
    assert.equal(b1Folders.size, 12, 'Batch 1 must serve 12 distinct folders');
    assert.ok(b1.every((r) => r.effective_round === 1));
    assert.ok(b1.some((r) => r.workspace_id === 1) && b1.some((r) => r.workspace_id === 2), 'Batch 1 must achieve WS1===WS2 parity via hashtext shuffle');

    // Mark Batch 1 rows fresh ('ok'), then claim Batch 2: remaining 6 unserved folders MUST be claimed first!
    const b1Keys = new Set(b1.map((r) => `${r.workspace_id}:${r.keyword_id}`));
    for (const wk of workspaceKeywords) {
      if (b1Keys.has(`${wk.workspace_id}:${wk.keyword_id}`)) {
        wk.last_crawled_at = '2026-12-28T06:00:00.000Z';
        wk.last_crawl_status = 'ok';
      }
    }
    const b2 = simulateZeroSubPlanClaim({ workspaceKeywords, folderItems, folders, workspaceIds: [1, 2], batchSize: 12, staleBeforeIso });
    assert.equal(b2.length, 12);
    const b2FirstSix = b2.slice(0, 6);
    assert.ok(b2FirstSix.every((r) => r.effective_round === 1), 'First 6 slots of Batch 2 must serve the 6 unserved folders at effective_round=1');
    for (const r of b2FirstSix) {
      assert.equal(b1Folders.has(`${r.workspace_id}:${r.primary_folder_id}`), false);
    }
    const allServedAfterB2 = new Set([...b1Folders, ...b2.map((r) => `${r.workspace_id}:${r.primary_folder_id}`)]);
    assert.equal(allServedAfterB2.size, 18, 'All 18 folders across WS1+WS2 must be served within 2 batches');
    assert.equal(new Set(b2.map((r) => `${r.workspace_id}:${r.primary_folder_id}`)).size, 12, 'Batch 2 must serve 12 distinct folders via effective_round + folder_rn');

    // Cross-stale_day tier interleaving: tier 2026-12-26 completes across folders before 2026-12-27, and 2026-12-27 resets folder_rn=1
    const tieredFolders = [
      { id: 1, workspace_id: 1, serp_crawl_enabled: true },
      { id: 2, workspace_id: 1, serp_crawl_enabled: true }
    ];
    const tieredWk = [
      { workspace_id: 1, keyword_id: 1, is_active: true, last_crawled_at: '2026-12-26T01:00:00.000Z', last_crawl_status: 'ok', crawl_lease_until: null },
      { workspace_id: 1, keyword_id: 2, is_active: true, last_crawled_at: '2026-12-26T02:00:00.000Z', last_crawl_status: 'ok', crawl_lease_until: null },
      { workspace_id: 1, keyword_id: 3, is_active: true, last_crawled_at: '2026-12-27T01:00:00.000Z', last_crawl_status: 'ok', crawl_lease_until: null },
      { workspace_id: 1, keyword_id: 4, is_active: true, last_crawled_at: '2026-12-26T01:00:00.000Z', last_crawl_status: 'ok', crawl_lease_until: null },
      { workspace_id: 1, keyword_id: 5, is_active: true, last_crawled_at: '2026-12-27T01:00:00.000Z', last_crawl_status: 'ok', crawl_lease_until: null },
      { workspace_id: 1, keyword_id: 6, is_active: true, last_crawled_at: '2026-12-28T05:00:00.000Z', last_crawl_status: 'partial', crawl_lease_until: null }
    ];
    const tieredItems = [
      { workspace_id: 1, folder_id: 1, keyword_id: 1, is_active: true },
      { workspace_id: 1, folder_id: 1, keyword_id: 2, is_active: true },
      { workspace_id: 1, folder_id: 1, keyword_id: 3, is_active: true },
      { workspace_id: 1, folder_id: 2, keyword_id: 4, is_active: true },
      { workspace_id: 1, folder_id: 2, keyword_id: 5, is_active: true },
      { workspace_id: 1, folder_id: 2, keyword_id: 6, is_active: true }
    ];
    const tiered = simulateZeroSubPlanClaim({
      workspaceKeywords: tieredWk, folderItems: tieredItems, folders: tieredFolders,
      workspaceIds: [1], batchSize: 10, staleBeforeIso
    });
    assert.deepEqual(tiered.map((r) => r.stale_day), ['2026-12-26', '2026-12-26', '2026-12-26', '2026-12-27', '2026-12-27', '2026-12-28']);
    // First 2 rows of 2026-12-26 are folder 1 and folder 2 (interleaved round 1), then both 2026-12-27 rows have folder_rn=1
    assert.equal(new Set(tiered.slice(0, 2).map((r) => r.primary_folder_id)).size, 2);
    assert.deepEqual(tiered.slice(3, 5).map((r) => r.folder_rn), [1, 1], 'stale_day in PARTITION BY resets folder_rn per day tier');
    assert.equal(tiered[5].keyword_id, 6, 'Same-day partial keyword stays due and is claimed');
  });
});

describe('266.2 [RT-NEW-02] Freeze AIMD Healthy Counter & Preserve backoffStrikeCount During >=5000ms Floor Brownout', () => {
  it('holds consecutiveHealthyCount=0 and backoffStrikeCount>0 across 60x 5500ms brownout at curRps=1.0 and 0.25, then recovers cleanly once <3500ms resumes', async () => {
    for (const startRps of [1.0, 0.25]) {
      for (const deferredMode of [false, true]) {
        const harness = createCasSessionHarness({ aimdTargetRps: startRps, backoffStrikeCount: 2 });
        const hooks = harness.session.getPrimaryAuthHooks();

        // 60 consecutive 5500ms brownout 200 OKs
        for (let i = 0; i < 60; i++) {
          if (deferredMode) {
            await hooks.onAuthRequestSent({ latencyMs: 5500, nowMs: 1_760_000_000_000 + i * 100 });
            await hooks.onAuthSuccess({ skipTelemetry: true, nowMs: 1_760_000_000_000 + i * 100 });
          } else {
            await hooks.onAuthSuccess({ latencyMs: 5500, nowMs: 1_760_000_000_000 + i * 100 });
          }
          const st = hooks.getState();
          assert.equal(st.backoffStrikeCount, 2, `strike must stay intact at req=${i + 1} (rps=${startRps}, deferred=${deferredMode})`);
          assert.equal(st.aimdTargetRps, startRps, `rps must stay at floor ${startRps}`);
          if (i >= AIMD_RPS_POLICY.latencyWindow - 1) {
            assert.equal(st.consecutiveHealthyCount, 0, `consecutiveHealthyCount must stay 0 once full brownout window forms`);
            assert.equal(st.recentLatenciesMs.length, AIMD_RPS_POLICY.latencyWindow, 'latency window must keep sliding');
          }
        }
        assert.equal(harness.getCasWrites(), 0, 'floor brownout must trigger 0 redundant DB CAS writes');

        // Resume fast 2200ms (<3500ms) responses: first 18 still have >=2 5500ms samples -> p95=5500ms -> still frozen
        for (let i = 0; i < 18; i++) {
          if (deferredMode) {
            await hooks.onAuthRequestSent({ latencyMs: 2200, nowMs: 1_760_000_100_000 + i * 100 });
            await hooks.onAuthSuccess({ skipTelemetry: true, nowMs: 1_760_000_100_000 + i * 100 });
          } else {
            await hooks.onAuthSuccess({ latencyMs: 2200, nowMs: 1_760_000_100_000 + i * 100 });
          }
        }
        assert.deepEqual(
          [hooks.getState().consecutiveHealthyCount, hooks.getState().backoffStrikeCount, hooks.getState().aimdTargetRps],
          [0, 2, startRps]
        );

        // Next 20 fast responses clear brownout (sample #19 drops p95 to 2200ms) and step up +0.15
        for (let i = 0; i < 20; i++) {
          if (deferredMode) {
            await hooks.onAuthRequestSent({ latencyMs: 2200, nowMs: 1_760_000_200_000 + i * 100 });
            await hooks.onAuthSuccess({ skipTelemetry: true, nowMs: 1_760_000_200_000 + i * 100 });
          } else {
            await hooks.onAuthSuccess({ latencyMs: 2200, nowMs: 1_760_000_200_000 + i * 100 });
          }
        }
        assert.equal(hooks.getState().aimdTargetRps, Number((startRps + 0.15).toFixed(4)));
        assert.equal(hooks.getState().backoffStrikeCount, 2, 'strike decay requires 60 healthy OKs');

        // Remaining 40 healthy fast responses reach 60 -> decays backoffStrikeCount 2 -> 0 and steps up +0.30 more
        for (let i = 0; i < 40; i++) {
          if (deferredMode) {
            await hooks.onAuthRequestSent({ latencyMs: 2200, nowMs: 1_760_000_300_000 + i * 100 });
            await hooks.onAuthSuccess({ skipTelemetry: true, nowMs: 1_760_000_300_000 + i * 100 });
          } else {
            await hooks.onAuthSuccess({ latencyMs: 2200, nowMs: 1_760_000_300_000 + i * 100 });
          }
        }
        assert.equal(hooks.getState().backoffStrikeCount, 0, 'backoffStrikeCount must decay cleanly after 60 <3500ms OKs');
        assert.equal(hooks.getState().aimdTargetRps, Number((startRps + 0.45).toFixed(4)));
      }
    }

    // Elevated 4000ms band: at curRps>=2.0 freezes consecutiveHealthyCount & never decays strikes; at curRps<2.0 steps up without decaying strikes
    const hiSlot = { aimdTargetRps: 2.0, aimdGeneration: 3, backoffStrikeCount: 2, consecutiveHealthyCount: 10, recentLatenciesMs: Array(20).fill(4000) };
    for (let i = 0; i < 60; i++) {
      const prop = evaluateAimdSuccessProposal(hiSlot);
      assert.equal(prop.shouldCas, false);
    }
    assert.deepEqual([hiSlot.consecutiveHealthyCount, hiSlot.backoffStrikeCount], [10, 2]);

    const recSlot = { aimdTargetRps: 0.25, aimdGeneration: 3, backoffStrikeCount: 2, consecutiveHealthyCount: 0, recentLatenciesMs: Array(20).fill(4000) };
    for (let i = 0; i < 60; i++) {
      const prop = evaluateAimdSuccessProposal(recSlot);
      if (prop.shouldCas) {
        assert.equal(prop.nextStrikeCount, 2, '4000ms recovery must NEVER decay strikes while p95 >= 3500ms');
        recSlot.aimdTargetRps = prop.nextTargetRps;
      }
    }
    assert.equal(recSlot.aimdTargetRps, 0.7);
  });
});

describe('266.3 [RT-NEW-11, RT-NEW-15, RT-NEW-19] Settings UI >=2.0 Parity, www_auth 3500ms Gate & Strict Numeric Coercion', () => {
  it('matches Settings UI computeAutoAdaptiveShardsPerCookieClient 1:1 with cookie-runtime-policy.mjs SSOT', () => {
    const clientCode = getSettingsClientConstantsAndDefaultsJs();
    const fn = new Function(`${clientCode}\nreturn computeAutoAdaptiveShardsPerCookieClient;`)();
    for (const k of [0, 1, 2, 3]) {
      for (const q of [0, 50, 200, 201, 500]) {
        for (const rps of [0.5, 1.24, 1.25, 1.99, 2.0, 2.5, 3.0, 4.0]) {
          assert.equal(
            fn(k, q, rps),
            computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: k, queueDepth: q, minTargetRps: rps }),
            `UI/SSOT mismatch for k=${k}, q=${q}, rps=${rps}`
          );
        }
      }
    }
    assert.equal(fn(1, 250, 2.0), 4, 'K=1, queueDepth>200, minTargetRps=2.0 must return 4 in Settings UI');
    assert.equal(fn(1, 250, 1.99), 2, 'K=1, queueDepth>200, minTargetRps=1.99 must stay 2 in Settings UI');
  });

  it('gates WWW_AUTH_HOST additive concurrency increase on p95 < 3500ms while preserving 1500ms ceiling on www', () => {
    const aimd = new AimdCtor({ nowFn: () => 1_760_000_000_000 });
    assert.equal(aimd.getLimit('www_auth'), 1);
    for (let i = 0; i < 40; i++) aimd.recordSuccess('www_auth', 7500, 200);
    assert.equal(aimd.getLimit('www_auth'), 1, '7500ms brownout must never ramp www_auth 1 -> 2');
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www_auth', 3500, 200);
    assert.equal(aimd.getLimit('www_auth'), 1, 'exact 3500ms ceiling must not ramp www_auth 1 -> 2');
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www_auth', 3499, 200);
    assert.equal(aimd.getLimit('www_auth'), 2, '3499ms (< 3500ms) must ramp www_auth 1 -> 2');

    // Non-auth www host still stays gated at 1500ms
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www', 2000, 200);
    assert.equal(aimd.getLimit('www'), 4, 'non-auth www must stay gated at p95ThresholdMs=1500ms');
  });

  it('rejects booleans, arrays, objects, null, undefined, and empty/whitespace strings before Number() parsing', () => {
    const badInputs = [true, false, null, undefined, '', '   ', '\t\n', [], [5], {}, NaN, Infinity, -Infinity, 'abc'];
    for (const bad of badInputs) {
      assert.equal(parseStrictFiniteNumber(bad), null, `parseStrictFiniteNumber(${JSON.stringify(bad)}) must be null`);
      assert.equal(normalizeManualShardsPerCookie(bad), null);
      assert.equal(computePerWorkerPacingRps(bad, bad), AIMD_RPS_POLICY.defaultRps);
    }
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: true, queueDepth: 300, minTargetRps: 2.0 }), 20);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 1, queueDepth: [300], minTargetRps: 2.0 }), 2);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 2, queueDepth: 0, minTargetRps: '   ' }), 4);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 2, queueDepth: 0, minTargetRps: [] }), 4);
    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: true, healthyCookieCount: 2 }), 1);
    assert.equal(shouldWarnManualShardCapAntiBan({ manualShardsPerCookie: 5, recommendedMaxIps: false }), true);

    const slot = { id: 1, aimdTargetRps: 2.0, aimdGeneration: 3, backoffStrikeCount: 0, consecutiveHealthyCount: 0, recentLatenciesMs: [] };
    for (const bad of badInputs) recordSlotLatencyAndCheckStepDown(slot, bad);
    assert.equal(slot.recentLatenciesMs.length, 0, 'invalid latency inputs must never push 0ms/1ms samples into recentLatenciesMs');

    const p429 = evaluateAimd429Proposal({ aimdTargetRps: true, aimdGeneration: false, backoffStrikeCount: [3] }, { retryAfterSec: true });
    assert.deepEqual([p429.expectedGeneration, p429.nextTargetRps, p429.nextStrikeCount, p429.cooldownSec], [1, 1.0, 1, 15]);

    const pacer = createCookieFleetPacer({
      slots: [{ id: 1, isEnabled: true, aimdTargetRps: 2.0 }],
      shardIndex: true,
      fleetPacing: { enabled: true, activeShards: [8], safeRpsPerCookie: '   ' }
    });
    assert.deepEqual([pacer.activeShards, pacer.baseSafeRps], [1, 2.0]);
  });
});
