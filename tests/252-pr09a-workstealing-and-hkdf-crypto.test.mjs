/**
 * tests/252-pr09a-workstealing-and-hkdf-crypto.test.mjs
 *
 * PR-09A Behavioral Verification Suite 2 (<= 490 NL, LF-only, 0 node:fs):
 * - 252.1: HKDF-SHA256 (pae:cookie-fingerprint:v1) domain separation, workspace scoping & fingerprint candidates
 * - 252.2: Fail-closed 503 missing key, lazy HKDF-HMAC upgrade, 409 DUPLICATE_COOKIE & 1-pass idempotent encryptWorkspaceCookies
 * - 252.3: Truthful decrypt_failed/misconfigured across all 5 getWorkspaceCookiePoolSummary callers & retired cookie-vault.mjs re-exports
 * - 252.4: Multi-workspace dispatch cap sum (resolvePhase1ACookieAwareCap & cluster-intel-runner plan-crawl)
 * - 252.5: Phase 1A keyword-velocity-lease-queue.mjs Anti-IP-Churn affinity, pre-claimed leaseToken & unconditional finally release
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, hkdfSync } from 'node:crypto';

import {
  buildWorkspaceCookieAad,
  encryptSecret,
  computeWorkspaceCookieHmac,
  computeWorkspaceCookieFingerprintCandidates
} from '../src/lib/secret-crypto.mjs';
import {
  computeCookieFingerprint,
  normalizeCookiePlaintextForFingerprint
} from '../src/modules/workspaces/cookie-pool-sql.mjs';
import * as cookiePoolMod from '../src/modules/workspaces/cookie-pool.mjs';
import * as workspaceContextMod from '../src/modules/workspaces/context.mjs';
import { encryptWorkspaceCookies } from '../scripts/encrypt-workspace-cookies.mjs';
import { resolvePhase1ACookieAwareCap } from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import {
  PHASE1A_LEASE_TTL_SECONDS,
  PHASE1A_DEFAULT_CLAIM_BATCH_SIZE,
  computeEligiblePhase1AWorkspacesForWorker,
  runPhase1AWorkStealingSweep
} from '../scripts/lib/keyword-velocity-lease-queue.mjs';
import { runPhase1ASerpHarvestForKeyword } from '../scripts/lib/keyword-velocity-db.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const KEY_CUR_HEX = '44'.repeat(32);
const KEY_PREV_HEX = '55'.repeat(32);
const KEY_CUR_BUF = Buffer.from(KEY_CUR_HEX, 'hex');
const KEY_PREV_BUF = Buffer.from(KEY_PREV_HEX, 'hex');
const RAW_A = '_pinterest_sess=pr09aHkdfAlpha_111111; _auth=1';
const RAW_A_REORDERED = '_auth=1; _pinterest_sess=pr09aHkdfAlpha_111111';
const RAW_B = '_pinterest_sess=pr09aHkdfBeta_222222; _auth=1';
const CANON_A = normalizeCookiePlaintextForFingerprint(RAW_A);

function makePoolSqlHarness(initialRows, { guestOnly = false, manualCap = null } = {}) {
  const rows = initialRows.map((r) => ({ ...r }));
  let nextId = Math.max(10, ...rows.map((r) => Number(r.id || 0))) + 1;
  let backfillWrites = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM\s+workspace_settings/i.test(q)) {
      return [{ workspace_id: 1, guest_only_discovery: guestOnly, auth_max_concurrent_shards_per_cookie: manualCap }];
    }
    if (/SELECT\s+id,\s*cookie_enc,\s*cookie_fingerprint[\s\S]*FOR\s+UPDATE/i.test(q)) {
      const wid = Number(vals[0]);
      return rows.filter((r) => r.workspace_id === wid).map((r) => ({ ...r }));
    }
    if (/UPDATE\s+workspace_cookie_pool[\s\S]*SET\s+cookie_fingerprint\s*=/i.test(q)) {
      backfillWrites += 1;
      const target = rows.find((r) => r.id === Number(vals[1]) && r.workspace_id === Number(vals[2]));
      if (target) target.cookie_fingerprint = vals[0];
      return [];
    }
    if (/INSERT\s+INTO\s+workspace_cookie_pool/i.test(q)) {
      const created = {
        id: nextId++,
        workspace_id: Number(vals[0]),
        label: vals[1],
        cookie_enc: vals[2],
        cookie_fingerprint: vals[3],
        is_enabled: vals[4] !== false,
        cookie_health: 'untested',
        cookie_checked_at: null,
        cookie_last_error: null,
        auth_cooldown_until: null,
        auth_daily_date: null,
        auth_daily_requests: 0,
        aimd_target_rps: 2.0
      };
      rows.push(created);
      return [{ ...created }];
    }
    if (/UPDATE\s+workspace_cookie_pool[\s\S]*SET\s+label\s*=/i.test(q) || /UPDATE\s+workspace_cookie_pool[\s\S]*SET\s+is_enabled\s*=/i.test(q)) {
      const cid = Number(vals[vals.length - 2]);
      const wid = Number(vals[vals.length - 1]);
      const target = rows.find((r) => r.id === cid && r.workspace_id === wid);
      if (!target) return [];
      if (/label\s*=/i.test(q) && typeof vals[0] === 'string') target.label = vals[0];
      if (/is_enabled\s*=/i.test(q)) {
        const bVal = vals.find((v) => typeof v === 'boolean');
        if (bVal !== undefined) target.is_enabled = bVal;
      }
      return [{ ...target }];
    }
    if (/UPDATE\s+workspace_cookie_pool[\s\S]*cookie_checked_at/i.test(q)) {
      const cid = Number(vals[vals.length - 2]);
      const wid = Number(vals[vals.length - 1]);
      const target = rows.find((r) => r.id === cid && r.workspace_id === wid);
      if (!target) return [];
      target.cookie_health = vals[0];
      target.cookie_last_error = vals[1];
      target.cookie_checked_at = '2026-12-28T01:00:00.000Z';
      return [{ ...target }];
    }
    if (/DELETE\s+FROM\s+workspace_cookie_pool[\s\S]*WHERE\s+id\s*=/i.test(q)) {
      const idx = rows.findIndex((r) => r.id === Number(vals[0]) && r.workspace_id === Number(vals[1]));
      if (idx === -1) return [];
      const [removed] = rows.splice(idx, 1);
      return [{ id: removed.id }];
    }
    if (/DELETE\s+FROM\s+workspace_cookie_pool[\s\S]*WHERE\s+workspace_id\s*=/i.test(q)) {
      const wid = Number(vals[0]);
      const removed = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].workspace_id === wid && !rows[i].__keepOnClear) {
          removed.push({ id: rows[i].id });
          rows.splice(i, 1);
        }
      }
      return removed;
    }
    if (/FROM\s+workspace_cookie_pool/i.test(q)) {
      const wid = Number(vals[0]);
      return rows.filter((r) => r.workspace_id === wid).map((r) => ({ ...r }));
    }
    return [];
  });
  return { sql, rows, getBackfillWrites: () => backfillWrites };
}

describe('252.1 HKDF-SHA256 Domain Separation & Workspace-Scoped Fingerprint Candidates', () => {
  it('derives HKDF-SHA256 pae:cookie-fingerprint:v1 subkey, isolates WS1 !== WS2, and produces primary/prev/legacy candidates', () => {
    const derivedKey = Buffer.from(
      hkdfSync('sha256', KEY_CUR_BUF, Buffer.alloc(0), Buffer.from('pae:cookie-fingerprint:v1', 'utf8'), 32)
    );
    const expectedWs1 = createHmac('sha256', derivedKey).update(`ws:1:${CANON_A}`, 'utf8').digest('hex');
    const rawKeyHmacWs1 = createHmac('sha256', KEY_CUR_BUF).update(`ws:1:${CANON_A}`, 'utf8').digest('hex');
    const ws1Hmac = computeWorkspaceCookieHmac(CANON_A, 1, KEY_CUR_BUF);
    const ws2Hmac = computeWorkspaceCookieHmac(CANON_A, 2, KEY_CUR_BUF);

    assert.equal(ws1Hmac, expectedWs1);
    assert.notEqual(ws1Hmac, rawKeyHmacWs1, 'HKDF domain separation must differ from raw-key HMAC');
    assert.notEqual(ws1Hmac, ws2Hmac, 'Identical cookie across WS1 and WS2 must yield distinct HKDF-HMACs');

    const cands = computeWorkspaceCookieFingerprintCandidates(CANON_A, 1, {
      env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX, COOKIE_ENCRYPTION_KEY_PREV: KEY_PREV_HEX },
      requirePrimary: true
    });
    const expectedPrev = computeWorkspaceCookieHmac(CANON_A, 1, KEY_PREV_BUF);
    const expectedLegacy = createHash('sha256').update(CANON_A, 'utf8').digest('hex');
    assert.deepEqual(cands, {
      primaryFingerprint: ws1Hmac,
      prevFingerprint: expectedPrev,
      legacySha256Fingerprint: expectedLegacy,
      allCandidates: [ws1Hmac, expectedPrev, expectedLegacy]
    });
    assert.throws(
      () => computeWorkspaceCookieFingerprintCandidates(CANON_A, 1, { env: { COOKIE_ENCRYPTION_KEY: '' }, requirePrimary: true }),
      (err) => err?.status === 503 && err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING'
    );
  });
});

describe('252.2 Fail-Closed 503, Lazy HKDF-HMAC Upgrade, 409 Dedup & encryptWorkspaceCookies Idempotency', () => {
  it('fails closed on missing key, lazily upgrades fingerprints with 409 dedup, and upgrades NULL/SHA256/PREV in 1 idempotent pass', async () => {
    const emptyHarness = makePoolSqlHarness([]);
    await assert.rejects(
      () => cookiePoolMod.addWorkspaceCookie(emptyHarness.sql, 1, RAW_A, { env: { COOKIE_ENCRYPTION_KEY: '' } }),
      (err) => err?.status === 503 && err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING'
    );
    await assert.rejects(
      () => cookiePoolMod.saveWorkspaceCookie(emptyHarness.sql, 1, RAW_A, { env: { COOKIE_ENCRYPTION_KEY: '' } }),
      (err) => err?.status === 503 && err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING'
    );
    assert.equal(emptyHarness.rows.length, 0);

    const primaryFpWs1 = computeWorkspaceCookieHmac(CANON_A, 1, KEY_CUR_BUF);
    const prevFpWs1 = computeWorkspaceCookieHmac(CANON_A, 1, KEY_PREV_BUF);
    const legacyShaA = computeCookieFingerprint(RAW_A);
    const encCurA = encryptSecret(RAW_A, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
    const encPrevA = encryptSecret(RAW_A, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: KEY_PREV_HEX } });

    // Lazy upgrade + 409 across NULL, legacy SHA-256, PREV-HMAC & reordered cookie segments
    for (const seed of [
      { label: 'null-fp', cookie_enc: encCurA, cookie_fingerprint: null },
      { label: 'legacy-sha256', cookie_enc: encCurA, cookie_fingerprint: legacyShaA },
      { label: 'prev-hmac', cookie_enc: encPrevA, cookie_fingerprint: prevFpWs1 }
    ]) {
      const h = makePoolSqlHarness([{ id: 1, workspace_id: 1, label: seed.label, cookie_enc: seed.cookie_enc, cookie_fingerprint: seed.cookie_fingerprint, is_enabled: true, cookie_health: 'valid' }]);
      await assert.rejects(
        () => cookiePoolMod.addWorkspaceCookie(h.sql, 1, RAW_A_REORDERED, {
          env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX, COOKIE_ENCRYPTION_KEY_PREV: KEY_PREV_HEX }
        }),
        (err) => err?.status === 409 && err?.code === 'DUPLICATE_COOKIE',
        `${seed.label} must reject reordered duplicate with 409`
      );
      assert.equal(h.getBackfillWrites(), 1);
      assert.equal(h.rows[0].cookie_fingerprint, primaryFpWs1);
    }

    // encryptWorkspaceCookies 1-pass idempotent upgrade + transient cross-workspace duplicateWorkspaceGroups (never persisted)
    const encWs2A = encryptSecret(RAW_A, { aad: buildWorkspaceCookieAad(2), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
    const encWs1B = encryptSecret(RAW_B, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
    const dbRows = [
      { id: 1, workspace_id: 1, cookie_enc: RAW_A, cookie_fingerprint: null },
      { id: 2, workspace_id: 1, cookie_enc: encWs1B, cookie_fingerprint: computeCookieFingerprint(RAW_B) },
      { id: 3, workspace_id: 2, cookie_enc: encWs2A, cookie_fingerprint: computeWorkspaceCookieHmac(CANON_A, 2, KEY_PREV_BUF) }
    ];
    const writtenFps = [];
    const rotSql = createMockSql((q, vals) => {
      if (/to_regclass/i.test(q)) return [{ reg: 'workspace_cookie_pool', sm_reg: null, has_id_col: true, has_workspace_col: true, has_cookie_col: true, has_fingerprint_col: true, has_updated_at_col: true }];
      if (/SELECT\s+id,\s*workspace_id,\s*cookie_enc,\s*cookie_fingerprint/i.test(q)) return dbRows.map((r) => ({ ...r }));
      if (/UPDATE\s+workspace_cookie_pool/i.test(q)) {
        const id = Number(vals[vals.length - 1]);
        const target = dbRows.find((r) => r.id === id);
        if (/cookie_enc\s*=[\s\S]*cookie_fingerprint\s*=/i.test(q)) {
          target.cookie_enc = vals[0];
          target.cookie_fingerprint = vals[1];
          writtenFps.push(vals[1]);
        } else if (/cookie_fingerprint\s*=/i.test(q)) {
          target.cookie_fingerprint = vals[0];
          writtenFps.push(vals[0]);
        }
        return [];
      }
      return [];
    });
    const envRot = { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX, COOKIE_ENCRYPTION_KEY_PREV: KEY_PREV_HEX };
    const pass1 = await encryptWorkspaceCookies(rotSql, { env: envRot });
    assert.deepEqual([pass1.encrypted, pass1.fingerprintsBackfilled, pass1.duplicateWorkspaceGroups.length], [1, 3, 1]);
    assert.deepEqual(pass1.duplicateWorkspaceGroups, [[1, 2]]);
    assert.equal(writtenFps.includes(legacyShaA), false, 'Transient cross-workspace SHA-256 must NEVER be written to DB');
    assert.notEqual(dbRows[0].cookie_fingerprint, dbRows[2].cookie_fingerprint);

    const pass2 = await encryptWorkspaceCookies(rotSql, { env: envRot });
    assert.deepEqual([pass2.encrypted, pass2.reencrypted, pass2.fingerprintsBackfilled, pass2.alreadyEncrypted], [0, 0, 0, 3]);
  });
});

describe('252.3 Truthful decrypt_failed / misconfigured Across All 5 Callers & Retired cookie-vault Re-Exports', () => {
  it('verifies decrypt_failed/misconfigured on all 5 mutation/probe summary callers and checks retired vault re-exports', async () => {
    const envCur = { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX };
    const encValidB = encryptSecret(RAW_B, { aad: buildWorkspaceCookieAad(1), env: envCur });
    const corruptRow = (id, extra = {}) => ({
      id, workspace_id: 1, label: `Corrupt #${id}`, cookie_enc: 'enc:v1:corrupted:badtag:badct',
      cookie_fingerprint: null, is_enabled: true, cookie_health: 'valid', cookie_last_error: null,
      auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0, aimd_target_rps: 2.0, ...extra
    });
    const validRow = (id) => ({
      id, workspace_id: 1, label: `Valid #${id}`, cookie_enc: encValidB,
      cookie_fingerprint: computeWorkspaceCookieHmac(normalizeCookiePlaintextForFingerprint(RAW_B), 1, KEY_CUR_BUF),
      is_enabled: true, cookie_health: 'valid', cookie_last_error: null,
      auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0, aimd_target_rps: 2.0
    });

    // 1. addWorkspaceCookie detects corrupt sibling in summary (expired_count includes decrypt_failed sibling)
    const hAdd = makePoolSqlHarness([corruptRow(1)]);
    const addOut = await cookiePoolMod.addWorkspaceCookie(hAdd.sql, 1, RAW_A, { env: envCur });
    assert.deepEqual([addOut.pool_size, addOut.healthy_count, addOut.expired_count], [2, 1, 1]);

    // 2. updateWorkspaceCookie returns truthful decrypt_failed / misconfigured when only corrupt row exists
    const hUpd = makePoolSqlHarness([corruptRow(1)]);
    const updOut = await cookiePoolMod.updateWorkspaceCookie(hUpd.sql, 1, 1, { label: 'Renamed' }, { env: envCur });
    assert.deepEqual([updOut.cookie_health, updOut.misconfigured, updOut.has_cookie], ['decrypt_failed', true, false]);

    // 3. deleteWorkspaceCookie deleting valid row leaves corrupt row -> truthful misconfigured summary
    const hDel = makePoolSqlHarness([corruptRow(1), validRow(2)]);
    const delOut = await cookiePoolMod.deleteWorkspaceCookie(hDel.sql, 1, 2, { env: envCur });
    assert.deepEqual([delOut.cookie_health, delOut.misconfigured, delOut.has_cookie], ['decrypt_failed', true, false]);

    // 4. clearWorkspaceCookie uses verified summary path (if corrupt row remains, truthful decrypt_failed)
    const hClr = makePoolSqlHarness([corruptRow(1, { __keepOnClear: true }), validRow(2)]);
    const clrOut = await cookiePoolMod.clearWorkspaceCookie(hClr.sql, 1, { env: envCur });
    assert.deepEqual([clrOut.deleted_count, clrOut.cookie_health, clrOut.misconfigured], [1, 'decrypt_failed', true]);

    // 5. persistPoolCookieProbeResult returns truthful decrypt_failed / misconfigured summary
    const hPrb = makePoolSqlHarness([corruptRow(1)]);
    const prbOut = await cookiePoolMod.persistPoolCookieProbeResult(hPrb.sql, 1, 1, { cookieHealth: 'valid', env: envCur });
    assert.deepEqual([prbOut.summary.cookie_health, prbOut.summary.misconfigured, prbOut.summary.has_cookie], ['decrypt_failed', true, false]);

    // Retired cookie-vault.mjs functions exported from BOTH cookie-pool.mjs and context.mjs
    const retiredFns = [
      'getWorkspaceCookieStatus', 'saveWorkspaceCookie', 'clearWorkspaceCookie',
      'resolveActivePinterestCookie', 'listWorkspaceCookies', 'updateWorkspaceCookie',
      'deleteWorkspaceCookie', 'resolvePoolCookieById', 'persistPoolCookieProbeResult'
    ];
    for (const fnName of retiredFns) {
      assert.equal(typeof cookiePoolMod[fnName], 'function', `cookie-pool.mjs must export ${fnName}`);
      assert.equal(typeof workspaceContextMod[fnName], 'function', `context.mjs must re-export ${fnName}`);
    }
  });
});

describe('252.4 Multi-Workspace Dispatch Cap Sum (Phase 1A & Cluster plan-crawl)', () => {
  it('sums per-workspace Zone-A caps across WS1 + WS2 / Pure Guest without WS1 crushing WS2', async () => {
    const mkMultiSql = (wsRows) => createMockSql((q) => (/FROM\s+active_ws/i.test(q) ? wsRows : []));
    const capSum1And5 = await resolvePhase1ACookieAwareCap(mkMultiSql([
      { workspace_id: 1, queue_depth: 40, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: null, healthy_count: 1, min_target_rps: 2.0 },
      { workspace_id: 2, queue_depth: 120, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: null, healthy_count: 5, min_target_rps: 2.0 }
    ]), { plannedShards: 20, workspaceId: null, serpKeywordIds: [1, 2, 3, 4] });
    assert.equal(capSum1And5, 12);

    const capSum2And6 = await resolvePhase1ACookieAwareCap(mkMultiSql([
      { workspace_id: 1, queue_depth: 40, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 2, healthy_count: 1, min_target_rps: 2.0 },
      { workspace_id: 2, queue_depth: 60, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 3, healthy_count: 2, min_target_rps: 2.0 }
    ]), { plannedShards: 20, workspaceId: null, serpKeywordIds: [1, 2, 3, 4] });
    assert.equal(capSum2And6, 8);

    const capIgnoringDiscGuest = await resolvePhase1ACookieAwareCap(mkMultiSql([
      { workspace_id: 1, queue_depth: 40, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 2, healthy_count: 1, min_target_rps: 2.0 },
      { workspace_id: 3, queue_depth: 80, guest_only_discovery: true, auth_max_concurrent_shards_per_cookie: 2, healthy_count: 1, min_target_rps: 2.0 }
    ]), { plannedShards: 20, workspaceId: null, serpKeywordIds: [1, 2, 3, 4] });
    assert.equal(capIgnoringDiscGuest, 4, 'Discovery-only guest_only_discovery must NOT uncap cookie-backed Phase 1A SERP');

    const capWithPureGuest = await resolvePhase1ACookieAwareCap(mkMultiSql([
      { workspace_id: 1, queue_depth: 40, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 2, healthy_count: 1, min_target_rps: 2.0 },
      { workspace_id: 3, queue_depth: 80, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: null, healthy_count: 0, min_target_rps: 2.0 }
    ]), { plannedShards: 20, workspaceId: null, serpKeywordIds: [1, 2, 3, 4] });
    assert.equal(capWithPureGuest, 20, 'True Pure Guest (K=0) sibling workspace contributes full 20 capacity');

    // cluster-intel-runner plan-crawl sums per-workspace caps across WS1 (1 cookie -> 2) + WS2 (2 cookies * 3 -> 6) = 8
    const envKeys = ['WORKSPACE_ID', 'FOLDER_ID', 'TARGET_PIN_ID', 'GITHUB_OUTPUT', 'TRIGGER_SOURCE', 'COOKIE_ENCRYPTION_KEY'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const savedArgv = process.argv.slice();
    try {
      process.argv = ['node', 'cluster-intelligence.mjs'];
      const multiSeeds = Array.from({ length: 16 }, (_, i) => ({
        pin_id: String(810000000000 + i),
        workspace_id: i < 4 ? 1 : 2,
        campaign_links: [{ workspace_id: i < 4 ? 1 : 2, folder_id: i < 4 ? 10 : 20 }]
      }));
      Object.assign(process.env, {
        WORKSPACE_ID: '', FOLDER_ID: '', TARGET_PIN_ID: multiSeeds.map((s) => s.pin_id).join(','), GITHUB_OUTPUT: '',
        TRIGGER_SOURCE: 'overnight_tail', COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX
      });
      const encWs1 = encryptSecret(RAW_A, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
      const encWs2 = encryptSecret(RAW_B, { aad: buildWorkspaceCookieAad(2), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
      const planSql = createMockSql((q, vals) => {
        if (/FROM\s+workspace_settings/i.test(q)) {
          const wid = Number(vals[0]);
          return [{ workspace_id: wid, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: wid === 1 ? null : 3, pin_graph_rules: { engine_mode: 'personalized' } }];
        }
        if (/FROM\s+workspace_cookie_pool/i.test(q)) {
          const wid = Number(vals[0]);
          if (wid === 1) return [{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: encWs1, aimd_target_rps: 2.0 }];
          return [
            { id: 2, workspace_id: 2, is_enabled: true, cookie_health: 'valid', cookie_enc: encWs2, aimd_target_rps: 2.0 },
            { id: 3, workspace_id: 2, is_enabled: true, cookie_health: 'valid', cookie_enc: encWs2, aimd_target_rps: 2.0 }
          ];
        }
        return [];
      });
      const planRes = await runClusterIntelligenceMain({
        getSql: () => planSql,
        sql: planSql,
        sqlWithRetry: (fn) => fn(planSql),
        jobMode: 'plan-crawl',
        buildTargetPinSeeds: () => multiSeeds,
        enrichCandidatesWithPinMetrics: async () => {}
      });
      assert.deepEqual([planRes.seedCount, planRes.maxShards, planRes.shardCount], [16, 8, 8]);
    } finally {
      process.argv = savedArgv;
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });
});

describe('252.5 Phase 1A Work-Stealing Lease Queue, Anti-IP-Churn Affinity & Unconditional Release', () => {
  it('bounds K=1 workspace to <=2/<=4 workers, forwards preClaimedLeaseToken, and leaves 0 stranded leases on throw/abort', async () => {
    assert.deepEqual([PHASE1A_LEASE_TTL_SECONDS, PHASE1A_DEFAULT_CLAIM_BATCH_SIZE], [600, 12]);
    const countWorkers = (workspaces, totalWorkers = 20) => {
      const counts = new Map(workspaces.map((w) => [w.workspaceId, 0]));
      for (let w = 0; w < totalWorkers; w++) {
        for (const wid of computeEligiblePhase1AWorkspacesForWorker({ workspaces, workerIndex: w, totalWorkers })) {
          counts.set(wid, (counts.get(wid) || 0) + 1);
        }
      }
      return counts;
    };
    const baseCounts = countWorkers([
      { workspaceId: 1, healthyCookieCount: 1, queueDepth: 50, minTargetRps: 2.0 },
      { workspaceId: 2, healthyCookieCount: 2, queueDepth: 100, minTargetRps: 2.0 },
      { workspaceId: 3, healthyCookieCount: 0, queueDepth: 80, minTargetRps: 2.0 }
    ]);
    assert.deepEqual([baseCounts.get(1), baseCounts.get(2), baseCounts.get(3)], [2, 4, 20]);

    const rampCounts = countWorkers([
      { workspaceId: 1, healthyCookieCount: 1, queueDepth: 250, minTargetRps: 3.1 },
      { workspaceId: 2, healthyCookieCount: 0, queueDepth: 40 }
    ]);
    assert.deepEqual([rampCounts.get(1), rampCounts.get(2)], [2, 20]);

    // Pre-claimed leaseToken pass-through into crawlFn via runPhase1ASerpHarvestForKeyword
    const preToken = '11111111-2222-4333-8444-555555555555';
    const seenCrawlOpts = [];
    const harvestSql = createMockSql(() => []);
    await runPhase1ASerpHarvestForKeyword(harvestSql, 77, {
      explicitWorkspaceId: 2,
      preClaimedLeaseToken: preToken,
      cookie: '',
      crawlFn: async (_s, kid, opts) => { seenCrawlOpts.push({ kid, leaseToken: opts.lease_token }); return { success: true }; }
    });
    assert.deepEqual(seenCrawlOpts, [{ kid: 77, leaseToken: preToken }]);

    // Unconditional finally releasePhase1ALeaseTokenBatch on throw AND AbortError -> 0 stranded leases
    for (const errFactory of [
      () => new Error('worker_boom'),
      () => new DOMException('worker_aborted', 'AbortError')
    ]) {
      const activeLeases = new Map();
      const dummySql = createMockSql(() => []);
      let claimN = 0;
      await assert.rejects(
        () => runPhase1AWorkStealingSweep(dummySql, {
          workspaceIds: [1, 2],
          makeLeaseToken: () => `aaaaaaaa-bbbb-4ccc-8ddd-00000000000${++claimN}`,
          claimBatchFn: async (_sql, { leaseToken }) => {
            activeLeases.set(leaseToken, [{ workspace_id: 1, keyword_id: 101 }]);
            return activeLeases.get(leaseToken);
          },
          releaseBatchFn: async (_sql, leaseToken) => {
            const cnt = activeLeases.get(leaseToken)?.length || 0;
            activeLeases.delete(leaseToken);
            return cnt;
          },
          processBatch: async () => { throw errFactory(); }
        }),
        /worker_boom|worker_aborted/
      );
      assert.equal(activeLeases.size, 0, 'Unconditional finally release must leave 0 stranded leases');
    }
  });
});
