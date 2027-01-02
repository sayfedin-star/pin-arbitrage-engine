/**
 * tests/281-settings-toggle-and-aimd-reset.test.mjs
 *
 * PR-17A Wave 2 Behavioral Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs` reads):
 * - 281.1 GET/PATCH `/api/system/settings` `enforce_daily_freshness_cap`, closed schema, 400 guards & precedence
 * - 281.2 `/settings` Card 8 freshness cap toggle, rollback, race guard & strict `/4 active` stage counter
 * - 281.3 `resetIdleAimdCookiePoolTargets` K=1 (`1.15` reset + `1.5` clamp) vs K>=2 (`2.0`) & `cookie-pool.mjs`
 * - 281.4 `scripts/overnight-preflight.mjs` SSOT reset, exact 11 `$GITHUB_OUTPUT` keys & policy logging
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  DEFAULT_OVERNIGHT_STAGES,
  OVERNIGHT_POLICY_KEYS,
  DEFAULT_ENFORCE_DAILY_FRESHNESS_CAP,
  resolveEffectiveDailyFreshnessCap
} from '../src/modules/system/system-settings-store.mjs';
import { SYSTEM_SETTINGS_200_SCHEMA } from '../src/routes/schemas/hot-responses.mjs';
import { resolvePhase1ACookieMaxRps, resolvePhase1AIdleResetRps } from '../src/lib/cookie-runtime-policy.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { resetIdleAimdCookiePoolTargets } from '../src/modules/workspaces/auth-session-sql.mjs';
import { loadWorkspaceCookiePool } from '../src/modules/workspaces/cookie-pool.mjs';
import { runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql,
  makeTestApp,
  okJson,
  readTempFileText,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

const VALID_COOKIE = '_pinterest_sess=pr17atestcookie1234567890abcdef; csrftoken=pr17acsrf0123456789; _auth=1';
const EXACT_PREFLIGHT_OUTPUT_KEYS = Object.freeze([
  'run_stage2_creator_sync', 'run_stage3_taxonomy', 'run_stage4_creator_metrics', 'run_stage5_domain_intel',
  'run_started_at', 'scheduled_for_utc', 'should_run', 'skip_reason', 'stage2_has_due', 'trigger_origin', 'utc_date'
]);

const parseKvLines = (text) => Object.fromEntries(
  String(text || '').split('\n').map((l) => { const i = l.indexOf('='); return i > 0 ? [l.slice(0, i), l.slice(i + 1)] : null; }).filter(Boolean)
);

function makeStatefulSettingsSql(initialJson = null) {
  let row = initialJson ? { overnight_stages: { ...initialJson }, updated_at: '2026-12-31T01:00:00.000Z' } : null;
  const sql = createMockSql((text, values) => {
    if (/FROM\s+workspaces\b/i.test(text)) {
      return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
    }
    if (/SELECT\s+overnight_stages,\s*updated_at\s+FROM\s+(?:public\.)?system_settings/i.test(text)) {
      return row ? [{ ...row, overnight_stages: { ...row.overnight_stages } }] : [];
    }
    if (/INSERT\s+INTO\s+(?:public\.)?system_settings/i.test(text)) {
      const parseVal = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
      const insertObj = parseVal(values[0]);
      const defaultsObj = parseVal(values[1]);
      const patchObj = parseVal(values[2]);
      row = {
        overnight_stages: row ? { ...defaultsObj, ...row.overnight_stages, ...patchObj } : { ...insertObj },
        updated_at: '2026-12-31T04:15:00.000Z'
      };
      return [{ ...row, overnight_stages: { ...row.overnight_stages } }];
    }
    return [];
  });
  return { sql, getRow: () => row };
}

function makeCookiePoolRowsSimulator(initialRows, nowMs) {
  const rows = initialRows.map((r) => ({ ...r }));
  const idleCutoffMs = nowMs - (6 * 3_600_000);
  const sql = createMockSql((text, values) => {
    if (/WITH\s+ws_counts\s+AS/i.test(text) && /UPDATE\s+workspace_cookie_pool/i.test(text)) {
      const hasWsFilter = /WHERE\s+workspace_id\s*=/i.test(text);
      const wid = hasWsFilter ? Number(values[0]) : null;
      const off = hasWsFilter ? 1 : 0;
      const singleMax = Number(values[off]);
      const singleReset = Number(values[off + 2]);
      const multiReset = Number(values[off + 3]);
      const counts = new Map();
      for (const r of rows) {
        if (wid !== null && r.workspace_id !== wid) continue;
        if (r.is_enabled === true && (r.cookie_health === 'valid' || r.cookie_health === 'untested')) {
          counts.set(r.workspace_id, (counts.get(r.workspace_id) || 0) + 1);
        }
      }
      const updated = [];
      for (const r of rows) {
        const k = counts.get(r.workspace_id);
        if (!k || r.is_enabled !== true || (r.cookie_health !== 'valid' && r.cookie_health !== 'untested')) continue;
        const rps32 = Math.fround(Number(r.aimd_target_rps));
        const overSingleMax = k <= 1 && rps32 > Math.fround(singleMax);
        const target = Math.fround(k <= 1 ? singleReset : multiReset);
        const cdMs = r.auth_cooldown_until ? Date.parse(r.auth_cooldown_until) : 0;
        const lastActMs = Math.max(Date.parse(r.updated_at || r.created_at), Date.parse(r.cookie_checked_at || r.created_at), cdMs || Date.parse(r.created_at));
        const idleEligible = r.backoff_strike_count === 0 && cdMs <= nowMs && rps32 < target && lastActMs <= idleCutoffMs;
        if (overSingleMax || idleEligible) {
          r.aimd_target_rps = overSingleMax ? singleMax : (k <= 1 ? singleReset : multiReset);
          r.aimd_generation += 1;
          updated.push({ id: r.id, aimd_target_rps: r.aimd_target_rps, aimd_generation: r.aimd_generation });
        }
      }
      return updated;
    }
    return [];
  });
  return { sql, rows };
}

describe('281.1 System Settings enforce_daily_freshness_cap Route, Closed Schema & Policy Precedence', () => {
  it('enforces closed schema, defaults false, updates top-level/combined fields, rejects invalid bodies & honors env override precedence', async () => {
    assert.deepEqual(OVERNIGHT_POLICY_KEYS, ['enforce_daily_freshness_cap']);
    assert.equal(DEFAULT_ENFORCE_DAILY_FRESHNESS_CAP, false);
    assert.equal(resolveEffectiveDailyFreshnessCap(null), false);
    assert.equal(resolveEffectiveDailyFreshnessCap({ enforce_daily_freshness_cap: true }), true);
    assert.equal(resolveEffectiveDailyFreshnessCap({ enforce_daily_freshness_cap: true }, { env: { ENFORCE_DAILY_FRESHNESS_CAP: 'false' } }), false);
    assert.equal(resolveEffectiveDailyFreshnessCap({ enforce_daily_freshness_cap: false }, { env: { ENFORCE_DAILY_FRESHNESS_CAP: 'YES' } }), true);
    assert.equal(resolveEffectiveDailyFreshnessCap({ enforce_daily_freshness_cap: false }, { env: { ENFORCE_DAILY_FRESHNESS_CAP: '1' }, explicitOverride: false }), false);

    assert.equal(SYSTEM_SETTINGS_200_SCHEMA.additionalProperties, false);
    assert.equal(SYSTEM_SETTINGS_200_SCHEMA.properties.overnight_stages.additionalProperties, false);
    assert.deepEqual(SYSTEM_SETTINGS_200_SCHEMA.properties.enforce_daily_freshness_cap, { type: 'boolean' });
    assert.deepEqual(
      [...SYSTEM_SETTINGS_200_SCHEMA.required].sort(),
      ['enforce_daily_freshness_cap', 'overnight_stages', 'success', 'updated_at']
    );

    const { sql, getRow } = makeStatefulSettingsSql();
    const app = makeTestApp({ sql });
    const headers = { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' };
    try {
      const g0 = await app.inject({ method: 'GET', url: '/api/system/settings', headers });
      assert.equal(g0.statusCode, 200);
      assert.deepEqual(g0.json(), {
        success: true,
        overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES },
        enforce_daily_freshness_cap: false,
        updated_at: null
      });

      const pCap = await app.inject({ method: 'PATCH', url: '/api/system/settings', headers, payload: JSON.stringify({ enforce_daily_freshness_cap: true }) });
      assert.equal(pCap.statusCode, 200);
      assert.deepEqual(pCap.json(), {
        success: true,
        overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES },
        enforce_daily_freshness_cap: true,
        updated_at: '2026-12-31T04:15:00.000Z'
      });
      assert.equal(getRow().overnight_stages.enforce_daily_freshness_cap, true);

      const pBoth = await app.inject({
        method: 'PATCH', url: '/api/system/settings', headers,
        payload: JSON.stringify({ overnight_stages: { stage5_domain_intel: false }, enforce_daily_freshness_cap: false })
      });
      assert.equal(pBoth.statusCode, 200);
      assert.deepEqual(pBoth.json(), {
        success: true,
        overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES, stage5_domain_intel: false },
        enforce_daily_freshness_cap: false,
        updated_at: '2026-12-31T04:15:00.000Z'
      });

      const g1 = await app.inject({ method: 'GET', url: '/api/system/settings', headers });
      assert.equal(g1.json().overnight_stages.stage5_domain_intel, false);
      assert.equal(g1.json().enforce_daily_freshness_cap, false);
      assert.equal('enforce_daily_freshness_cap' in g1.json().overnight_stages, false);

      for (const badPayload of [
        {},
        { enforce_daily_freshness_cap: 'true' },
        { enforce_daily_freshness_cap: 1 },
        { enforce_daily_freshness_cap: null },
        { overnight_stages: { enforce_daily_freshness_cap: true } },
        { overnight_stages: { stage2_creator_sync: true }, unknown_key: false },
        { unknown_policy: true }
      ]) {
        const res = await app.inject({ method: 'PATCH', url: '/api/system/settings', headers, payload: JSON.stringify(badPayload) });
        assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}`);
        assert.equal(res.json().error, 'BAD_REQUEST');
      }
    } finally {
      await app.close();
    }
  });
});

describe('281.2 /settings Card 8 Freshness Cap Toggle & /4 active Invariant', () => {
  it('wires toggleEnforceDailyFreshnessCap, preserves /4 active strictly for stages 2..5, handles rollback & races', async () => {
    const html = getSettingsPageHtml();
    const jsCode = getClientJsAsset('settings').code;
    assertPhase4BV5HtmlHygiene([['settings-card8-281', html]]);
    assert.ok(html.includes('id="set-overnight-enforce-freshness-cap"'));
    assert.ok(html.includes("overnightEnabledCount() + '/4 active'"));
    for (const banned of ['x-html', 'innerHTML', 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
      assert.equal(html.includes(banned), false);
      assert.equal(jsCode.includes(banned), false);
    }

    let failPatch = false;
    let deferredGet = null;
    let deferredPatch = null;
    let serverState = {
      success: true,
      overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: false, stage5_domain_intel: true },
      enforce_daily_freshness_cap: false,
      updated_at: '2026-12-31T02:00:00.000Z'
    };
    const requests = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: jsCode,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        requests.push({ url: u, method, body });
        if (u === '/api/system/settings' && method === 'GET') {
          if (deferredGet) { const p = deferredGet; deferredGet = null; return p; }
          return okJson(serverState);
        }
        if (u === '/api/system/settings' && method === 'PATCH') {
          if (deferredPatch) { const p = deferredPatch; deferredPatch = null; return p; }
          if (failPatch) return okJson({ success: false, error: 'INTERNAL_SERVER_ERROR', message: 'save failed' }, 500);
          serverState = {
            ...serverState,
            ...(body.overnight_stages ? { overnight_stages: { ...serverState.overnight_stages, ...body.overnight_stages } } : {}),
            ...(typeof body.enforce_daily_freshness_cap === 'boolean' ? { enforce_daily_freshness_cap: body.enforce_daily_freshness_cap } : {}),
            updated_at: '2026-12-31T04:30:00.000Z'
          };
          return okJson(serverState);
        }
        return okJson({ success: true, cookies: [], disk: { available: false } });
      }
    });
    const vm = rig.appInstance;
    assertAlpineTemplateBindings({
      html, appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'settings-card8-281-alpine'
    });

    await vm.loadSystemSettings();
    assert.deepEqual([vm.enforceDailyFreshnessCap, vm.overnightEnabledCount()], [false, 3]);

    await vm.toggleEnforceDailyFreshnessCap(true);
    assert.deepEqual(requests.find((r) => r.method === 'PATCH').body, { enforce_daily_freshness_cap: true });
    assert.deepEqual([vm.enforceDailyFreshnessCap, vm.overnightEnabledCount()], [true, 3]);

    failPatch = true;
    const errEl = { checked: false };
    await vm.toggleEnforceDailyFreshnessCap(false, errEl);
    assert.deepEqual([vm.enforceDailyFreshnessCap, errEl.checked], [true, true]);
    assert.ok(vm.systemSettingsError.includes('save failed'));

    failPatch = false;
    let resolvePatch;
    deferredPatch = new Promise((r) => { resolvePatch = r; });
    const patchesBefore = requests.filter((r) => r.method === 'PATCH').length;
    const p1 = vm.toggleEnforceDailyFreshnessCap(false, { checked: false });
    const blockedStageEl = { checked: false };
    await vm.toggleOvernightStage('stage2_creator_sync', false, blockedStageEl);
    assert.equal(blockedStageEl.checked, true);
    assert.equal(requests.filter((r) => r.method === 'PATCH').length, patchesBefore + 1);
    resolvePatch(okJson({ ...serverState, enforce_daily_freshness_cap: false }));
    await p1;
    assert.equal(vm.enforceDailyFreshnessCap, false);

    let resolveGet;
    deferredGet = new Promise((r) => { resolveGet = r; });
    const staleLoad = vm.loadSystemSettings();
    await vm.toggleEnforceDailyFreshnessCap(true);
    resolveGet(okJson({ ...serverState, enforce_daily_freshness_cap: false }));
    await staleLoad;
    assert.equal(vm.enforceDailyFreshnessCap, true);

    serverState = { success: true };
    await vm.loadSystemSettings();
    assert.deepEqual([vm.enforceDailyFreshnessCap, vm.overnightEnabledCount()], [false, 4]);
  });
});

describe('281.3 resetIdleAimdCookiePoolTargets & cookie-pool.mjs K-Aware Reset + Clamp', () => {
  it('computes per-workspace K, resets >=6h idle cookies to 1.15 (K<=1) / 2.0 (K>=2), clamps K<=1 over 1.5, and avoids float4 loops', async () => {
    const nowMs = Date.UTC(2026, 11, 31, 4, 0, 0);
    const oldTs = new Date(nowMs - (8 * 3_600_000)).toISOString();
    const freshTs = new Date(nowMs - (30 * 60_000)).toISOString();
    const sim = makeCookiePoolRowsSimulator([
      { id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 0.5, aimd_generation: 1, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
      { id: 2, workspace_id: 2, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 2.0, aimd_generation: 3, backoff_strike_count: 2, auth_cooldown_until: null, updated_at: freshTs, cookie_checked_at: freshTs, created_at: oldTs },
      { id: 3, workspace_id: 3, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 1.3, aimd_generation: 1, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
      { id: 4, workspace_id: 4, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 1.149999976158142, aimd_generation: 2, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
      { id: 5, workspace_id: 5, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 1.15, aimd_generation: 1, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
      { id: 6, workspace_id: 5, is_enabled: true, cookie_health: 'untested', aimd_target_rps: 2.5, aimd_generation: 4, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
      { id: 7, workspace_id: 6, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: freshTs, cookie_checked_at: freshTs, created_at: oldTs },
      { id: 8, workspace_id: 6, is_enabled: true, cookie_health: 'expired', aimd_target_rps: 0.4, aimd_generation: 1, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
      { id: 9, workspace_id: 7, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 0.5, aimd_generation: 1, backoff_strike_count: 1, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
      { id: 10, workspace_id: 8, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 0.5, aimd_generation: 1, backoff_strike_count: 0, auth_cooldown_until: new Date(nowMs + 60_000).toISOString(), updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs }
    ], nowMs);

    const res = await resetIdleAimdCookiePoolTargets(sim.sql, null);
    assert.deepEqual([res.ok, res.resetCount, res.resetIds], [true, 4, [1, 2, 5, 7]]);
    assert.deepEqual(
      [resolvePhase1AIdleResetRps(1), resolvePhase1AIdleResetRps(2), resolvePhase1ACookieMaxRps(1)],
      [1.15, 2.0, 1.5]
    );
    assert.equal(sim.sql.calls[0].sql.includes('::real'), true);
    const byId = Object.fromEntries(sim.rows.map((r) => [r.id, r]));
    assert.deepEqual(
      [byId[1].aimd_target_rps, byId[2].aimd_target_rps, byId[3].aimd_target_rps, byId[5].aimd_target_rps, byId[6].aimd_target_rps, byId[7].aimd_target_rps, byId[9].aimd_target_rps, byId[10].aimd_target_rps],
      [1.15, 1.5, 1.3, 2.0, 2.5, 1.5, 0.5, 0.5]
    );
    assert.equal(byId[4].aimd_generation, 2, 'IEEE-754 float4 1.15 must not trigger repeat reset');

    // cookie-pool.mjs candidate detection & fallback alignment
    const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const enc = encryptSecret(VALID_COOKIE, { aad: buildWorkspaceCookieAad(1), env });
    const makePoolSql = (rows, updateRows = []) => createMockSql((q) => {
      if (/UPDATE\s+workspace_cookie_pool/i.test(q)) return updateRows;
      if (/FROM\s+workspace_cookie_pool/i.test(q)) return rows;
      if (/FROM\s+workspace_settings/i.test(q)) return [{ auth_max_concurrent_shards_per_cookie: null }];
      return [];
    });

    const clampPoolSql = makePoolSql(
      [{ id: 21, label: 'solo', cookie_enc: enc, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0, updated_at: freshTs, cookie_checked_at: freshTs, created_at: oldTs }],
      [{ id: 21, aimd_generation: 2 }]
    );
    const clampPool = await loadWorkspaceCookiePool(clampPoolSql, 1, { env });
    assert.equal(clampPoolSql.calls.filter((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql)).length, 1);
    assert.deepEqual([clampPool.cookies[0].aimdTargetRps, clampPool.cookies[0].aimdGeneration], [1.5, 2]);

    const float4Sql = makePoolSql(
      [{ id: 22, label: 'f4', cookie_enc: enc, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 1.149999976158142, aimd_generation: 2, backoff_strike_count: 0, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs }]
    );
    await loadWorkspaceCookiePool(float4Sql, 1, { env });
    assert.equal(float4Sql.calls.filter((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql)).length, 0);

    const k2Sql = makePoolSql(
      [
        { id: 23, label: 'a', cookie_enc: enc, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 1.15, aimd_generation: 1, backoff_strike_count: 0, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
        { id: 24, label: 'b', cookie_enc: enc, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs }
      ],
      [{ id: 23, aimd_generation: 2 }]
    );
    const k2Pool = await loadWorkspaceCookiePool(k2Sql, 1, { env });
    assert.equal(k2Sql.calls.filter((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql)).length, 1);
    assert.equal(k2Pool.cookies.find((c) => c.id === 23).aimdTargetRps, 2.0);
  });
});

describe('281.4 scripts/overnight-preflight.mjs SSOT Reset, 11 Output Keys & Policy Logging', () => {
  it('delegates idle reset to SSOT, preserves exact 11 GITHUB_OUTPUT keys, and logs enforce_daily_freshness_cap', async () => {
    const nowMs = Date.UTC(2026, 11, 31, 1, 17, 0);
    const sql = createMockSql((q) => {
      if (/INSERT\s+INTO\s+(?:public\.)?trends_cache/i.test(q)) return [{ filter_key: 'run_guard:2026-12-31' }];
      if (/WITH\s+ws_counts\s+AS/i.test(q) && /UPDATE\s+workspace_cookie_pool/i.test(q)) return [{ id: 1, aimd_target_rps: 1.5, aimd_generation: 2 }];
      return [];
    });
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try {
      await withTempSyntheticRepo('pae-281-pre-', { 'out.txt': '', 'sum.md': '' }, async (dir) => {
        const [outPath, sumPath] = [path.join(dir, 'out.txt'), path.join(dir, 'sum.md')];
        const res = await runOvernightPreflight({
          sql, nowMs,
          getSystemSettingsFn: async () => ({ overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES }, enforce_daily_freshness_cap: false }),
          queryActiveCreatorsForDispatchFn: async () => [],
          env: {
            GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', WORKSPACE_ID: 'all',
            ENFORCE_DAILY_FRESHNESS_CAP: 'true', GITHUB_RUN_ID: 'pre-281', GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: sumPath
          }
        });
        assert.deepEqual([res.should_run, res.enforce_daily_freshness_cap, res.aimd_idle_reset_count], [true, true, 1]);
        const updateCall = sql.calls.find((c) => /UPDATE\s+(?:public\.)?workspace_cookie_pool/i.test(c.sql));
        assert.ok(updateCall && /WITH\s+ws_counts\s+AS/i.test(updateCall.sql) && updateCall.sql.includes('::real'));
        assert.equal(sql.calls.some((c) => /aimd_target_rps\s*=\s*2\.0/i.test(c.sql)), false);

        const kv = parseKvLines(await readTempFileText(outPath));
        assert.deepEqual(Object.keys(kv).sort(), [...EXACT_PREFLIGHT_OUTPUT_KEYS]);
        assert.equal('enforce_daily_freshness_cap' in kv, false);
        const summary = await readTempFileText(sumPath);
        assert.match(summary, /\| Daily Freshness Cap \| ON \(enforce\) \|/);
        assert.match(summary, /SSOT K-aware policy/);
        assert.ok(logs.some((l) => l.includes('enforce_daily_freshness_cap=true')));
      });

      await withTempSyntheticRepo('pae-281-skip-', { 'out.txt': '', 'sum.md': '' }, async (dir) => {
        const skipSql = createMockSql(() => []);
        const [outPath, sumPath] = [path.join(dir, 'out.txt'), path.join(dir, 'sum.md')];
        const res = await runOvernightPreflight({
          sql: skipSql, nowMs,
          getSystemSettingsFn: async () => ({ overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES }, enforce_daily_freshness_cap: false }),
          env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'skip-281', GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: sumPath }
        });
        assert.deepEqual([res.should_run, res.enforce_daily_freshness_cap], [false, false]);
        assert.deepEqual(Object.keys(parseKvLines(await readTempFileText(outPath))).sort(), [...EXACT_PREFLIGHT_OUTPUT_KEYS]);
        assert.match(await readTempFileText(sumPath), /\| Daily Freshness Cap \| OFF \(default\) \|/);
        assert.ok(logs.some((l) => l.includes('enforce_daily_freshness_cap=false')));
      });
    } finally {
      console.log = origLog;
    }
  });
});
