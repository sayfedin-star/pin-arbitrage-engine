/**
 * tests/188-pr41-system-settings-and-ui.test.mjs
 *
 * PR #41 Pillar 1 + Pillar 5 Behavioral Suite (`<= 490 NL`, zero `node:fs` reads):
 * 1. Migration `007_system_settings.sql` LF-only, 0 BOM, idempotency, 0 forbidden DDL / `idx_dir_ws_visibility_saves`.
 * 2. `system-settings-store.mjs` exports, strict patch normalization, fail-safe defaults, OID-3802 `jsonbParam`,
 *    and `isFatalPgSqlError` propagation.
 * 3. `GET` & `PATCH /api/system/settings` strict canonical shape, closed schema, `no-store`, auth/CSRF,
 *    and zero workspace settings cache invalidation.
 * 4. `/settings` Card 8 SSR markup, Alpine binding audit, UTC formatting, instant toggle,
 *    error rollback, out-of-order race guard, and silent catch-all `{ success: true }` compatibility.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { verifyMigrationsDirectoryParity } from '../scripts/lib/dag-migration-parity.mjs';
import { getMigrationFiles, validateMigrationContent, splitSqlStatements } from '../scripts/migrate.mjs';
import {
  OVERNIGHT_STAGE_KEYS,
  DEFAULT_OVERNIGHT_STAGES,
  normalizeOvernightStagesPatch,
  getSystemSettings,
  updateSystemSettings
} from '../src/modules/system/system-settings-store.mjs';
import { workspaceSettingsBootstrapCache } from '../src/lib/cache-registry.mjs';
import { isStrictNoStorePath } from '../src/http/conditional-cache.mjs';
import { SYSTEM_SETTINGS_200_SCHEMA } from '../src/routes/schemas/hot-responses.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import {
  EXPECTED_CANONICAL_MIGRATIONS,
  TEST_API_KEY,
  createMockSql,
  loadMigrationBytes,
  loginTestSession,
  makeTestApp,
  okJson
} from './helpers/mock-harness.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

const NO_STORE = 'private, no-store, no-cache, must-revalidate';

function makeStatefulSystemSql(initialStages = null, initialUpdatedAt = '2026-12-23T08:15:00.000Z') {
  let row = initialStages ? { overnight_stages: { ...initialStages }, updated_at: initialUpdatedAt } : null;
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
      const defaultsObj = values.length >= 3 ? parseVal(values[1]) : DEFAULT_OVERNIGHT_STAGES;
      const patchObj = values.length >= 3 ? parseVal(values[2]) : insertObj;
      const nextStages = row ? { ...defaultsObj, ...row.overnight_stages, ...patchObj } : { ...insertObj };
      row = { overnight_stages: nextStages, updated_at: '2026-12-23T14:30:00.000Z' };
      return [{ ...row, overnight_stages: { ...row.overnight_stages } }];
    }
    return [];
  });
  return { sql, getRow: () => row };
}

describe('188.1 Migration 007_system_settings.sql Hygiene & Parity', () => {
  it('enforces LF-only, 0 BOM, idempotent singleton DDL, 0 forbidden DDL, and 0 idx_dir_ws_visibility_saves', async () => {
    const raw = await loadMigrationBytes('007_system_settings.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '007 must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '007 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const mig007 = getMigrationFiles().find((f) => f.version === '007');
    assert.ok(mig007 && mig007.filename === '007_system_settings.sql');
    const val = validateMigrationContent(mig007, text);
    assert.equal(val.valid, true);
    assert.equal(val.hasConcurrently, false);

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    assert.equal(stmts.length, 2, '007 must contain strictly 2 idempotent statements (CREATE TABLE + INSERT seed)');
    const joined = stmts.join('\n');
    assert.match(joined, /CREATE TABLE IF NOT EXISTS public\.system_settings/i);
    assert.match(joined, /id SMALLINT PRIMARY KEY DEFAULT 1 CHECK \(id = 1\)/i);
    assert.match(joined, /chk_system_settings_overnight_stages_obj CHECK \(jsonb_typeof\(overnight_stages\) = 'object'\)/i);
    assert.match(joined, /WITH \(fillfactor = 80\)/i);
    assert.match(joined, /INSERT INTO public\.system_settings \(id\) VALUES \(1\) ON CONFLICT \(id\) DO NOTHING/i);
    assert.equal(/\b(?:BEGIN|COMMIT|CONCURRENTLY|DELETE\s+FROM\s+(?:public\.)?schema_migrations|idx_dir_ws_visibility_saves)\b/i.test(joined), false);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true, `Migration parity failed: ${parity.violations.join('; ')}`);
    assert.equal(parity.migrations.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.equal(parity.migrations.includes('007_system_settings.sql'), true);
  });
});

describe('188.2 System Settings Store Unit Contracts', () => {
  it('locks frozen constants, validates strict boolean patches, merges rows, uses OID-3802 jsonbParam, and rethrows fatal PG errors', async () => {
    assert.equal(Object.isFrozen(OVERNIGHT_STAGE_KEYS), true);
    assert.equal(Object.isFrozen(DEFAULT_OVERNIGHT_STAGES), true);
    assert.deepEqual(OVERNIGHT_STAGE_KEYS, [
      'stage2_creator_sync', 'stage3_taxonomy', 'stage4_creator_metrics', 'stage5_domain_intel'
    ]);
    assert.deepEqual(DEFAULT_OVERNIGHT_STAGES, {
      stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: true
    });

    assert.deepEqual(normalizeOvernightStagesPatch({ stage5_domain_intel: false }), {
      ok: true, stagesPatch: { stage5_domain_intel: false }
    });
    assert.deepEqual(normalizeOvernightStagesPatch({ stage2_creator_sync: false, stage3_taxonomy: true }), {
      ok: true, stagesPatch: { stage2_creator_sync: false, stage3_taxonomy: true }
    });

    for (const bad of [
      null, undefined, [], 'false', 123, new Date(), {},
      { stage1_daily_pulse: false }, { stage6_retention: false }, { unknown_key: true },
      { stage2_creator_sync: 'false' }, { stage3_taxonomy: 0 }, { stage4_creator_metrics: null }, { stage5_domain_intel: undefined }
    ]) {
      const r = normalizeOvernightStagesPatch(bad);
      assert.equal(r.ok, false, `Expected rejection for ${JSON.stringify(bad)}`);
      assert.equal(r.error, 'BAD_REQUEST');
    }

    // Fail-safe missing row -> defaults + enforce_daily_freshness_cap: false + updated_at: null
    const emptySql = createMockSql(() => []);
    assert.deepEqual(await getSystemSettings(emptySql), {
      overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES },
      enforce_daily_freshness_cap: false,
      updated_at: null
    });

    // Partial persisted row + Date updated_at -> safe merge over defaults + ISO string
    const partialSql = createMockSql(() => [{
      overnight_stages: { stage5_domain_intel: false, stage3_taxonomy: 'corrupt_non_bool' },
      updated_at: new Date('2026-12-23T09:05:00.000Z')
    }]);
    assert.deepEqual(await getSystemSettings(partialSql), {
      overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: false },
      enforce_daily_freshness_cap: false,
      updated_at: '2026-12-23T09:05:00.000Z'
    });

    // Fatal PG SQLSTATE MUST rethrow; transient error degrades by default and throws under throwOnTransient
    const fatalSql = createMockSql(() => {
      throw Object.assign(new Error('relation "system_settings" does not exist'), { code: '42P01' });
    });
    await assert.rejects(() => getSystemSettings(fatalSql), (err) => err.code === '42P01');

    const transientSql = createMockSql(() => {
      throw Object.assign(new Error('too many clients already'), { code: '53300' });
    });
    assert.deepEqual(await getSystemSettings(transientSql), {
      overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES },
      enforce_daily_freshness_cap: false,
      updated_at: null
    });
    await assert.rejects(() => getSystemSettings(transientSql, { throwOnTransient: true }), (err) => err.code === '53300');

    // updateSystemSettings executes 1 atomic INSERT..ON CONFLICT JSONB merge (0 prior SELECT), binds OID-3802 jsonbParam, and rejects bad patch before SQL
    const { sql, getRow } = makeStatefulSystemSql({
      stage2_creator_sync: false, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: true
    });
    const updated = await updateSystemSettings(sql, { stage5_domain_intel: false });
    assert.deepEqual(updated, {
      overnight_stages: { stage2_creator_sync: false, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: false },
      enforce_daily_freshness_cap: false,
      updated_at: '2026-12-23T14:30:00.000Z'
    });
    assert.deepEqual(getRow().overnight_stages, { ...updated.overnight_stages, enforce_daily_freshness_cap: false });
    assert.equal(sql.calls.length, 1, 'updateSystemSettings must perform strictly 1 atomic SQL statement (0 unlocked read-modify-write SELECT)');

    const insertCall = sql.calls[0];
    assert.match(insertCall.sql, /INSERT INTO system_settings[\s\S]*ON CONFLICT \(id\) DO UPDATE SET[\s\S]*\|\|[\s\S]*COALESCE\(system_settings\.overnight_stages,\s*'\{\}'::jsonb\)\s*\|\|/i);
    assert.deepEqual(insertCall.paramOids, [3802, 3802, 3802], 'All 3 dynamic JSONB params must bind via OID-3802 jsonbParam');
    assert.equal(/\$\d+::jsonb|\?::jsonb/i.test(insertCall.sql), false, 'Dynamic JSONB write must never use dynamic ::jsonb cast');

    const callsBeforeBad = sql.calls.length;
    await assert.rejects(() => updateSystemSettings(sql, { stage1_daily_pulse: false }), (err) => err.status === 400);
    assert.equal(sql.calls.length, callsBeforeBad, 'Invalid patch must reject before touching SQL');
    await assert.rejects(() => updateSystemSettings(transientSql, { stage5_domain_intel: false }), (err) => err.code === '53300');
  });
});

describe('188.3 HTTP API Routes GET / PATCH /api/system/settings', () => {
  it('enforces auth/CSRF, closed schema, no-store, strict PATCH body, 405, 503, and 0 workspace cache invalidation', async () => {
    assert.equal(isStrictNoStorePath({ url: '/api/system/settings' }), true, '/api/system/settings must be registered in STRICT_NO_STORE_EXACT_PATHS');
    assert.equal(isStrictNoStorePath({ url: '/api/system/settings?t=1' }), true);
    assert.equal(SYSTEM_SETTINGS_200_SCHEMA.additionalProperties, false);
    assert.equal(SYSTEM_SETTINGS_200_SCHEMA.properties.overnight_stages.additionalProperties, false);
    assert.equal(SYSTEM_SETTINGS_200_SCHEMA.properties.enforce_daily_freshness_cap.type, 'boolean');
    assert.equal(SYSTEM_SETTINGS_200_SCHEMA.required.includes('enforce_daily_freshness_cap'), true);

    const { sql } = makeStatefulSystemSql();
    const app = makeTestApp({ sql });
    const apiHeaders = { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' };
    try {
      // Unauthenticated -> 401
      const unauthGet = await app.inject({ method: 'GET', url: '/api/system/settings' });
      const unauthPatch = await app.inject({ method: 'PATCH', url: '/api/system/settings', payload: { overnight_stages: { stage5_domain_intel: false } } });
      assert.deepEqual([unauthGet.statusCode, unauthPatch.statusCode], [401, 401]);

      // GET with empty DB -> 200 defaults + updated_at: null + strict no-store + 0 ETag
      const g0 = await app.inject({ method: 'GET', url: '/api/system/settings', headers: apiHeaders });
      assert.equal(g0.statusCode, 200);
      assert.equal(g0.headers['cache-control'], NO_STORE);
      assert.equal(g0.headers.etag, undefined);
      assert.deepEqual(g0.json(), {
        success: true,
        overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES },
        enforce_daily_freshness_cap: false,
        updated_at: null
      });

      // Seed workspaceSettingsBootstrapCache and verify PATCH /api/system/settings does NOT evict it
      const sentinelCacheKey = 'ws:1:sql:test-188:settings';
      workspaceSettingsBootstrapCache.set(sentinelCacheKey, { sentinel: true });

      const p1 = await app.inject({
        method: 'PATCH',
        url: '/api/system/settings',
        headers: apiHeaders,
        payload: JSON.stringify({ overnight_stages: { stage5_domain_intel: false } })
      });
      assert.equal(p1.statusCode, 200);
      assert.equal(p1.headers['cache-control'], NO_STORE);
      assert.deepEqual(p1.json(), {
        success: true,
        overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: false },
        enforce_daily_freshness_cap: false,
        updated_at: '2026-12-23T14:30:00.000Z'
      });
      assert.equal(workspaceSettingsBootstrapCache.has(sentinelCacheKey), true, 'PATCH /api/system/settings must NOT invalidate workspace_settings caches');
      workspaceSettingsBootstrapCache.delete(sentinelCacheKey);

      // Subsequent GET reflects persisted state
      const g1 = await app.inject({ method: 'GET', url: '/api/system/settings', headers: apiHeaders });
      assert.equal(g1.statusCode, 200);
      assert.equal(g1.json().overnight_stages.stage5_domain_intel, false);

      // Strict canonical body rejections (400 BAD_REQUEST)
      for (const badPayload of [
        {},
        { stage5_domain_intel: false },
        { overnight_stages: { stage5_domain_intel: false }, extra: true },
        { overnight_stages: null },
        { overnight_stages: [] },
        { overnight_stages: {} },
        { overnight_stages: { stage1_daily_pulse: false } },
        { overnight_stages: { stage6_retention: false } },
        { overnight_stages: { stage2_creator_sync: 'false' } },
        { overnight_stages: { stage3_taxonomy: 0 } }
      ]) {
        const badRes = await app.inject({
          method: 'PATCH',
          url: '/api/system/settings',
          headers: apiHeaders,
          payload: JSON.stringify(badPayload)
        });
        assert.equal(badRes.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}`);
        assert.equal(badRes.json().error, 'BAD_REQUEST');
      }

      // Browser session + CSRF enforcement
      const sess = await loginTestSession(app);
      assert.equal(sess.res.statusCode, 200);
      const sessGet = await app.inject({ method: 'GET', url: '/api/system/settings', headers: { cookie: sess.cookie } });
      assert.equal(sessGet.statusCode, 200);
      const sessPatchNoCsrf = await app.inject({
        method: 'PATCH', url: '/api/system/settings',
        headers: { cookie: sess.cookie, 'content-type': 'application/json' },
        payload: JSON.stringify({ overnight_stages: { stage2_creator_sync: false } })
      });
      assert.equal(sessPatchNoCsrf.statusCode, 403);
      const sessPatchOk = await app.inject({
        method: 'PATCH', url: '/api/system/settings',
        headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrfToken, 'content-type': 'application/json' },
        payload: JSON.stringify({ overnight_stages: { stage2_creator_sync: false } })
      });
      assert.equal(sessPatchOk.statusCode, 200);
      assert.deepEqual(sessPatchOk.json().overnight_stages, {
        stage2_creator_sync: false, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: false
      });

      // Disallowed HTTP method -> 405
      const m405 = await app.inject({ method: 'POST', url: '/api/system/settings', headers: apiHeaders, payload: '{}' });
      assert.equal(m405.statusCode, 405);
    } finally {
      await app.close();
    }

    // Transient DB failure on GET returns 503 DB_UNAVAILABLE (never fake 200)
    const errSql = createMockSql((q) => {
      if (/FROM\s+workspaces\b/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      throw Object.assign(new Error('too many clients already'), { code: '53300' });
    });
    const errApp = makeTestApp({ sql: errSql });
    try {
      const r503 = await errApp.inject({ method: 'GET', url: '/api/system/settings', headers: apiHeaders });
      assert.equal(r503.statusCode, 503);
      assert.equal(r503.json().error, 'DB_UNAVAILABLE');
    } finally {
      await errApp.close();
    }
  });
});

describe('188.4 /settings Card 8 SSR Markup & Alpine Client Behavior', () => {
  it('renders Card 8 cleanly, passes Alpine/V5 audits, handles instant toggle, rollback, UTC format, and empty catch-all mocks', async () => {
    const html = getSettingsPageHtml();
    const jsCode = getClientJsAsset('settings').code;

    assertPhase4BV5HtmlHygiene([['settings-card8', html]]);
    for (const token of [
      'id="overnight-stages"',
      'Global Overnight Pipeline Stages (Stages 2–5)',
      'GLOBAL · ALL WORKSPACES',
      'Stages 0 (Preflight), 1 (Daily Pulse), 6 (Maintenance, Retention &amp; Rollup), 7 (Overnight Tail Drain), and 8 (Audit Digest)',
      'Disabling Stage 5 pauses external WHOIS/ads.txt enrichment while Stage 6 keeps /domains rollups fresh.',
      'set-overnight-stage2', 'set-overnight-stage3', 'set-overnight-stage4', 'set-overnight-stage5',
      'set-overnight-enforce-freshness-cap', 'toggleEnforceDailyFreshnessCap(',
      'toggleOvernightStage(', 'formatSystemSettingsUpdatedAtUtc(systemSettingsUpdatedAt)'
    ]) {
      assert.ok(html.includes(token), `Card 8 HTML missing "${token}"`);
    }
    for (const banned of ['toLocaleDateString', 'toLocaleTimeString', 'toLocaleString', 'x-html', 'innerHTML']) {
      assert.equal(html.includes(banned), false, `Card 8 HTML must not contain ${banned}`);
      assert.equal(jsCode.includes(banned), false, `Settings client JS must not contain ${banned}`);
    }
    assert.equal(/Profile Views|Monthly Reach/i.test(html), false, 'Card 8 HTML must not use legacy Profile Views / Monthly Reach copy');

    let failPatch = false;
    let deferredSystemGet = null;
    let deferredSystemPatch = null;
    let systemGetResponse = {
      success: true,
      overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: false, stage4_creator_metrics: true, stage5_domain_intel: true },
      updated_at: '2026-12-23T09:45:00.000Z'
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
        if (u === '/api/workspaces/settings') return okJson({ success: true, workspace_id: 1, settings: { default_serp_top_n: 25 } });
        if (u === '/api/workspaces/cookies') return okJson({ success: true, workspace_id: 1, cookies: [], pool_size: 0, healthy_count: 0 });
        if (u === '/api/workspaces/storage') return okJson({ success: true, workspace_id: 1, disk: { available: false, alert_level: 'unknown' } });
        if (u === '/api/workspaces') return okJson({ success: true, active_workspace_id: 1, workspaces: [{ id: 1, name: 'Default', is_default: true }] });
        if (u === '/api/system/settings' && method === 'GET') {
          if (deferredSystemGet) { const p = deferredSystemGet; deferredSystemGet = null; return p; }
          return okJson(systemGetResponse);
        }
        if (u === '/api/system/settings' && method === 'PATCH') {
          if (deferredSystemPatch) { const p = deferredSystemPatch; deferredSystemPatch = null; return p; }
          if (failPatch) return okJson({ success: false, error: 'INTERNAL_SERVER_ERROR', message: 'DB write failed' }, 500);
          systemGetResponse = {
            success: true,
            overnight_stages: { ...systemGetResponse.overnight_stages, ...body.overnight_stages },
            updated_at: '2026-12-23T18:05:00.000Z'
          };
          return okJson(systemGetResponse);
        }
        return okJson({ success: true });
      }
    });
    const vm = rig.appInstance;
    assertAlpineTemplateBindings({
      html, appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'settings-card8-alpine'
    });

    // Hydrate via loadAll() -> loads Card 8 async + formats UTC
    await vm.loadAll(false);
    assert.deepEqual({ ...vm.overnightStages }, {
      stage2_creator_sync: true, stage3_taxonomy: false, stage4_creator_metrics: true, stage5_domain_intel: true
    });
    assert.equal(vm.overnightEnabledCount(), 3);
    assert.equal(vm.formatSystemSettingsUpdatedAtUtc(vm.systemSettingsUpdatedAt), '2026-12-23 09:45 UTC');
    assert.equal(vm.systemSettingsError, '');
    assert.equal(vm.errorMessage, '');

    // Instant toggle preserves unsaved Cards 1–4 edits and patches canonical body
    vm.form.default_serp_top_n = 42;
    assert.equal(vm.unsavedChangesCount, 1);
    await vm.toggleOvernightStage('stage5_domain_intel', false);
    const patchCall = requests.find((r) => r.url === '/api/system/settings' && r.method === 'PATCH');
    assert.deepEqual(patchCall.body, { overnight_stages: { stage5_domain_intel: false } });
    assert.equal(vm.overnightStages.stage5_domain_intel, false);
    assert.equal(vm.overnightEnabledCount(), 2);
    assert.equal(vm.formatSystemSettingsUpdatedAtUtc(vm.systemSettingsUpdatedAt), '2026-12-23 18:05 UTC');
    assert.equal(vm.form.default_serp_top_n, 42, 'Card 8 instant toggle must preserve unsaved Cards 1–4 edits');

    // Error rollback on failed PATCH (reverts toggle & DOM input.checked, sets Card 8 error, leaves top-level errorMessage empty)
    failPatch = true;
    const failInputEl = { checked: false };
    await vm.toggleOvernightStage('stage2_creator_sync', false, failInputEl);
    assert.equal(vm.overnightStages.stage2_creator_sync, true, 'Failed PATCH must roll back toggle to previous value');
    assert.equal(failInputEl.checked, true, 'Failed PATCH must restore inputEl.checked on rollback');
    assert.ok(vm.systemSettingsError.includes('DB write failed'));
    assert.equal(vm.errorMessage, '', 'Card 8 error must not clobber top-level errorMessage');

    // Same-frame early-return guard: concurrent second toggle while PATCH is in flight resyncs inputEl.checked without firing 2nd PATCH
    failPatch = false;
    let resolveSlowPatch;
    deferredSystemPatch = new Promise((r) => { resolveSlowPatch = r; });
    const patchCountBefore = requests.filter((r) => r.url === '/api/system/settings' && r.method === 'PATCH').length;
    const firstToggle = vm.toggleOvernightStage('stage4_creator_metrics', false, { checked: false });
    const secondInputEl = { checked: true };
    await vm.toggleOvernightStage('stage3_taxonomy', true, secondInputEl);
    assert.equal(secondInputEl.checked, false, 'Early-return guard must resync DOM checkbox to overnightStages state');
    assert.equal(requests.filter((r) => r.url === '/api/system/settings' && r.method === 'PATCH').length, patchCountBefore + 1);
    resolveSlowPatch(okJson({
      success: true,
      overnight_stages: { ...systemGetResponse.overnight_stages, stage4_creator_metrics: false },
      updated_at: '2026-12-23T18:10:00.000Z'
    }));
    await firstToggle;
    assert.equal(vm.overnightStages.stage4_creator_metrics, false);

    // Catch-all { success: true } without overnight_stages (tests/126 & tests/140 mock compatibility)
    failPatch = false;
    systemGetResponse = { success: true };
    await vm.loadSystemSettings();
    assert.deepEqual({ ...vm.overnightStages }, DEFAULT_OVERNIGHT_STAGES);
    assert.equal(vm.systemSettingsUpdatedAt, null);
    assert.equal(vm.systemSettingsError, '');
    assert.equal(vm.errorMessage, '');

    // Out-of-order race guard: stale GET resolving after toggleOvernightStage does not overwrite fresher toggle
    let resolveSlowGet;
    deferredSystemGet = new Promise((r) => { resolveSlowGet = r; });
    systemGetResponse = { success: true, overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES }, updated_at: '2026-12-23T19:00:00.000Z' };
    const staleLoad = vm.loadSystemSettings();
    assert.equal(vm.isLoadingSystemSettings, true);
    await vm.toggleOvernightStage('stage4_creator_metrics', false);
    assert.equal(vm.overnightStages.stage4_creator_metrics, false);
    resolveSlowGet(okJson({
      success: true,
      overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES },
      updated_at: '2026-12-23T01:00:00.000Z'
    }));
    await staleLoad;
    assert.equal(vm.overnightStages.stage4_creator_metrics, false, 'Stale loadSystemSettings must not overwrite fresher toggle');
    assert.equal(vm.isLoadingSystemSettings, false, 'Spinner must clear cleanly after stale load settles');
  });
});
