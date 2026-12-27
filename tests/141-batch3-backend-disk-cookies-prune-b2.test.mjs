/**
 * tests/141-batch3-backend-disk-cookies-prune-b2.test.mjs
 *
 * Batch 3 Backend Behavioral Regression Locks (<= 490 NL, LF-only, 0 node:fs, 0 public IPv4):
 *  1. Lock #1: `disk-telemetry.mjs` `/data` priority over `'/'` + `mount_path` in `/api/workspaces/storage` & `/api/health`.
 *  2. Lock #2 (Server): `POST /api/workspaces/retention/prune` strict 400 validation + `nullified` excluded from `totals.total`.
 *  3. Lock #3 (Server): Disabled-cookie decrypt isolation in `GET /api/workspaces/cookies`, retired singular `/cookie*`,
 *     Option A1 lean 5-key `/api/workspaces/settings`, Option B2 `resolveEffectiveExecutionMode`, and Migration `004` DDL.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { collectDiskTelemetry } from '../src/db/disk-telemetry.mjs';
import { scopedTaxonomyCache } from '../src/lib/cache-registry.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { validateWorkflowChoiceInputs, dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import { resolveEffectiveExecutionMode } from '../src/modules/workspaces/context.mjs';
import { extractExtraExtractionTargetKeys } from '../src/modules/workspaces/settings-stage1-helpers.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import { validateMigrationContent, splitSqlStatements } from '../scripts/migrate.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  createMockSql,
  loadMigrationBytes,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const AUTH_HDR = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const makeStatfs = (totalBlocks, availBlocks, bsize = 4096) => ({
  bsize,
  blocks: totalBlocks,
  bavail: availBlocks,
  bfree: availBlocks
});

describe('141.1 [Lock #1] disk-telemetry.mjs /data Priority & mount_path Exposure (/storage & /health)', () => {
  it('prioritizes PAE_DISK_PATH > PGDATA > /data (when present on Linux) > cwd > / and classifies alert levels honestly', async () => {
    const probed = [];
    const dataFirst = await collectDiskTelemetry({
      sql: null,
      env: {},
      platform: 'linux',
      existsSyncFn: (p) => p === '/data',
      statfsSyncFn: (p) => {
        probed.push(p);
        if (p === '/data') return makeStatfs(1000, 220); // 78.0% used -> warning
        return makeStatfs(1000, 900); // '/' only 10% used (must NOT shadow /data!)
      }
    });
    assert.deepEqual(probed, ['/data'], 'Linux host with /data must statfs /data BEFORE cwd or /');
    assert.deepEqual(
      [dataFirst.available, dataFirst.mount_path, dataFirst.usage_pct, dataFirst.alert_level],
      [true, '/data', 78, 'warning']
    );

    // PAE_DISK_PATH overrides PGDATA and /data
    const explicitProbed = [];
    const explicitDisk = await collectDiskTelemetry({
      sql: null,
      env: { PAE_DISK_PATH: '/data/postgres', PGDATA: '/var/lib/pg' },
      platform: 'linux',
      existsSyncFn: () => true,
      statfsSyncFn: (p) => {
        explicitProbed.push(p);
        return makeStatfs(1000, 100); // 90.0% -> critical
      }
    });
    assert.deepEqual(explicitProbed, ['/data/postgres']);
    assert.deepEqual([explicitDisk.mount_path, explicitDisk.usage_pct, explicitDisk.alert_level], ['/data/postgres', 90, 'critical']);

    // PGDATA overrides /data when PAE_DISK_PATH is unset
    const pgdataProbed = [];
    const pgdataDisk = await collectDiskTelemetry({
      sql: null,
      env: { PGDATA: '/mnt/pg16' },
      platform: 'linux',
      existsSyncFn: () => true,
      statfsSyncFn: (p) => {
        pgdataProbed.push(p);
        return makeStatfs(1000, 750); // 25.0% -> ok
      }
    });
    assert.deepEqual(pgdataProbed, ['/mnt/pg16']);
    assert.deepEqual([pgdataDisk.mount_path, pgdataDisk.usage_pct, pgdataDisk.alert_level], ['/mnt/pg16', 25, 'ok']);

    // Absent /data falls back past /data cleanly to cwd / '/'
    const fallbackProbed = [];
    const fallbackDisk = await collectDiskTelemetry({
      sql: null,
      env: {},
      platform: 'linux',
      existsSyncFn: () => false,
      statfsSyncFn: (p) => {
        fallbackProbed.push(p);
        if (p === '/') return makeStatfs(1000, 500);
        throw new Error('ENOENT');
      }
    });
    assert.equal(fallbackProbed.includes('/data'), false, 'Absent /data must not be statfs-probed');
    assert.equal(fallbackDisk.mount_path, '/');

    // Total statfs failure degrades honestly to unknown (never fakes 0% / ok)
    const unavail = await collectDiskTelemetry({
      sql: null,
      env: {},
      platform: 'linux',
      existsSyncFn: () => false,
      statfsSyncFn: () => { throw new Error('EPERM'); }
    });
    assert.deepEqual([unavail.available, unavail.mount_path, unavail.usage_pct, unavail.alert_level], [false, null, null, 'unknown']);
  });

  it('exposes disk.mount_path on lean 3-key GET /api/workspaces/storage and authenticated GET /api/health (omitted on unauth /api/health)', async () => {
    const sql = createMockSql((q) => {
      if (/SELECT 1/i.test(q)) return [{ alive: 1 }];
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true }];
      if (/pg_database_size/i.test(q)) return [{ database_size_bytes: 64 * 1024 * 1024 }];
      if (/pg_total_relation_size/i.test(q)) return [{ table_name: 'universal_master_pins', total_bytes: 32 * 1024 * 1024, table_bytes: 20 * 1024 * 1024, index_bytes: 12 * 1024 * 1024, estimated_rows: 15000 }];
      return [];
    });
    const app = await createPooledTestApp({ sql, env: { PAE_DISK_PATH: process.cwd() } });
    try {
      const storageRes = await app.inject({ method: 'GET', url: '/api/workspaces/storage', headers: AUTH_HDR(1) });
      assert.equal(storageRes.statusCode, 200);
      assert.match(String(storageRes.headers['cache-control'] || ''), /no-store/i);
      const stBody = storageRes.json();
      assert.deepEqual(Object.keys(stBody).sort(), ['disk', 'success', 'workspace_id'], '/api/workspaces/storage must be strictly lean 3-key payload');
      assert.equal(stBody.disk.available, true);
      assert.equal(stBody.disk.mount_path, process.cwd());
      assert.equal(stBody.disk.database_size_bytes, 64 * 1024 * 1024);

      const authHealth = await app.inject({ method: 'GET', url: '/api/health', headers: AUTH_HDR(1) });
      assert.equal(authHealth.statusCode, 200);
      assert.equal(authHealth.json().disk?.mount_path, process.cwd(), 'Authenticated /api/health must expose disk.mount_path');

      const extUnauthHealth = await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '10.0.0.55' });
      assert.equal(extUnauthHealth.statusCode, 200);
      assert.equal(extUnauthHealth.json().disk, undefined, 'External unauthenticated /api/health must omit disk telemetry');
    } finally {
      await app.close();
    }
  });
});

describe('141.2 [Lock #2 Server] Manual Prune Strict 400 Validation & Nullified Separation', () => {
  it('rejects empty/NaN/out-of-range/malformed prune requests with HTTP 400 (0 SQL writes) and excludes nullified UPDATEs from totals.total', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, retention_enabled: true, retention_days: 95 }];
      if (/DELETE FROM pins_daily_metrics/i.test(q) || /FROM pins_daily_metrics\s+pdm/i.test(q)) return [{ affected_count: 3, scanned_count: 3, cnt: 3 }];
      if (/UPDATE workspace_newborn_pins[\s\S]*last_run_id\s*=\s*NULL/i.test(q) || /FROM workspace_newborn_pins\s+wnp/i.test(q)) return [{ cnt: 17 }];
      if (/DELETE FROM keyword_serp_positions/i.test(q) || /FROM keyword_serp_positions\s+ksp/i.test(q)) return [{ cnt: 4 }];
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const badPayloads = [
        { retention_days: '' },
        { retention_days: null },
        { retention_days: 'NaN' },
        { retention_days: 'abc' },
        { retention_days: 29 },
        { retention_days: 3651 },
        { retention_days: 90.5 },
        { retention_days: true },
        { dry_run: 'true' },
        { dry_run: 1 }
      ];
      const callsBeforeBad = sql.calls.length;
      for (const bad of badPayloads) {
        const res = await app.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: AUTH_HDR(1), payload: JSON.stringify(bad) });
        assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(bad)}, got ${res.statusCode}: ${res.body}`);
        assert.equal(res.json().error, 'BAD_REQUEST');
      }
      const badArray = await app.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: AUTH_HDR(1), payload: JSON.stringify([95]) });
      assert.equal(badArray.statusCode, 400);
      const badJson = await app.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: AUTH_HDR(1), payload: '{not-valid-json' });
      assert.equal(badJson.statusCode, 400);
      assert.equal(sql.calls.slice(callsBeforeBad).filter((c) => /^\s*(DELETE|UPDATE)\b/i.test(c.sql)).length, 0, 'Rejected prune payloads must execute 0 SQL writes');

      // Direct pruner + HTTP route: nullified UPDATEs (17) live in nullified / totals.nullified and NEVER inflate totals.total (4 + 3 = 7)
      const directRes = await runTelemetryRetentionPruner(sql, { workspaceId: 1, dryRun: false, retentionDays: 95, maxBatchesPerTable: 1 });
      assert.equal('workspace_newborn_pins_last_run_nullified' in directRes.classes.class_b, false, 'Class B deletes must exclude nullified UPDATE counter');
      assert.deepEqual(directRes.nullified, { workspace_newborn_pins_last_run_nullified: 17 });
      assert.deepEqual([directRes.totals.class_b, directRes.totals.class_c, directRes.totals.total, directRes.totals.nullified], [4, 3, 7, 17]);

      for (const dryRun of [true, false]) {
        const okRes = await app.inject({
          method: 'POST',
          url: '/api/workspaces/retention/prune',
          headers: AUTH_HDR(1),
          payload: JSON.stringify({ dry_run: dryRun, retention_days: 95 })
        });
        assert.equal(okRes.statusCode, 200, okRes.body);
        const body = okRes.json();
        assert.equal(body.dry_run, dryRun);
        assert.equal(body.totals.total, 7, `dry_run=${dryRun}: totals.total must count deleted rows ONLY (7, excluding 17 nullified UPDATEs)`);
        assert.equal(body.totals.nullified, 17, `dry_run=${dryRun}: totals.nullified must report 17 separately`);
        assert.deepEqual(body.nullified, { workspace_newborn_pins_last_run_nullified: 17 }, `dry_run=${dryRun}: Fastify response schema must preserve nullified object`);
        assert.equal('workspace_newborn_pins_last_run_nullified' in body.classes.class_b, false);
      }
    } finally {
      await app.close();
    }

    // Nullified-only non-dry-run prune (totals.total === 0, totals.nullified === 17) must still invalidate workspace caches
    const nullifyOnlySql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, retention_enabled: true, retention_days: 95 }];
      if (/UPDATE workspace_newborn_pins[\s\S]*last_run_id\s*=\s*NULL/i.test(q) || /FROM workspace_newborn_pins\s+wnp/i.test(q)) return [{ cnt: 17 }];
      return [];
    });
    const nullApp = await createPooledTestApp({ sql: nullifyOnlySql });
    const cacheKey = 'ws:1:folder:99:nullified-only-prune-lock';
    try {
      scopedTaxonomyCache.set(cacheKey, { seeded: true });
      const dryNullRes = await nullApp.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: AUTH_HDR(1),
        payload: JSON.stringify({ dry_run: true, retention_days: 95 })
      });
      assert.equal(dryNullRes.statusCode, 200);
      assert.ok(scopedTaxonomyCache.get(cacheKey), 'dry_run=true nullified-only prune must NOT invalidate caches');

      const liveNullRes = await nullApp.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: AUTH_HDR(1),
        payload: JSON.stringify({ dry_run: false, retention_days: 95 })
      });
      assert.equal(liveNullRes.statusCode, 200, liveNullRes.body);
      const liveNullBody = liveNullRes.json();
      assert.deepEqual([liveNullBody.totals.total, liveNullBody.totals.nullified], [0, 17]);
      assert.deepEqual(liveNullBody.nullified, { workspace_newborn_pins_last_run_nullified: 17 });
      assert.equal(scopedTaxonomyCache.get(cacheKey), undefined, 'Non-dry-run nullified-only prune must call invalidateWorkspaceCaches(wid)');
    } finally {
      scopedTaxonomyCache.delete(cacheKey);
      await nullApp.close();
    }
  });
});

describe('141.3 [Lock #3 Server] Disabled-Cookie Decrypt Isolation, Option A1/B2 & Migration 004', () => {
  it('isolates disabled corrupt cookies from misconfigured vault status in GET /api/workspaces/cookies and retires singular /cookie*', async () => {
    const goodRaw = '_pinterest_sess=healthyEnabledSecret_1122334455; _auth=1';
    const badRaw = '_pinterest_sess=disabledCorruptSecret_9988776655; _auth=1';
    const encGood = encryptSecret(goodRaw, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const encBad = encryptSecret(badRaw, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX } });

    let activePool = [];
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4, extraction_targets: {}, pin_graph_rules: {} }];
      if (/FROM workspace_cookie_pool/i.test(q)) return activePool.map((r) => ({ ...r }));
      return [];
    });

    const app = await createPooledTestApp({ sql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const origErr = console.error;
    console.error = () => {};
    try {
      // Case A: 1 healthy enabled cookie + 1 disabled corrupt cookie -> vault MUST remain healthy (misconfigured !== true)
      activePool = [
        { id: 1, workspace_id: 1, label: 'Healthy', cookie_enc: encGood, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 },
        { id: 2, workspace_id: 1, label: 'Old Disabled', cookie_enc: encBad, is_enabled: false, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }
      ];
      const resA = await app.inject({ method: 'GET', url: '/api/workspaces/cookies', headers: AUTH_HDR(1) });
      assert.equal(resA.statusCode, 200);
      assert.match(String(resA.headers['cache-control'] || ''), /no-store/i);
      const bodyA = resA.json();
      assert.equal(bodyA.misconfigured, undefined, 'Disabled decrypt-failed cookie must NEVER mark vault misconfigured when enabled healthy sibling exists');
      assert.deepEqual([bodyA.has_cookie, bodyA.cookie_health, bodyA.pool_size, bodyA.enabled_count, bodyA.healthy_count, bodyA.expired_count], [true, 'valid', 2, 1, 1, 0]);
      assert.equal(bodyA.cookies.find((c) => c.id === 2)?.cookie_health, 'decrypt_failed', 'Disabled corrupt slot still surfaces per-row decrypt_failed badge');
      assert.equal(resA.body.includes(goodRaw) || resA.body.includes(badRaw) || resA.body.includes('enc:v1:'), false, '0 secrets/ciphertext on wire');
      const setA = (await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: AUTH_HDR(1) })).json();
      assert.deepEqual(
        [setA.cookie_status.misconfigured, setA.cookie_status.healthy_count, setA.cookie_status.expired_count, setA.zone_a_guard.healthy_count, setA.zone_a_guard.expired_count],
        [undefined, 1, 0, 1, 0],
        'Case A: /settings must match /cookies (disabled corrupt slot never inflates expired_count or flips misconfigured)'
      );

      // Case B: ONLY 1 disabled corrupt cookie (0 enabled) -> missing, NEVER misconfigured
      activePool = [
        { id: 2, workspace_id: 1, label: 'Only Disabled Corrupt', cookie_enc: encBad, is_enabled: false, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }
      ];
      const resB = await app.inject({ method: 'GET', url: '/api/workspaces/cookies', headers: AUTH_HDR(1) });
      assert.equal(resB.statusCode, 200);
      assert.equal(resB.json().misconfigured, undefined, 'Disabled-only corrupt cookie must NOT set misconfigured: true');
      assert.deepEqual([resB.json().has_cookie, resB.json().cookie_health, resB.json().enabled_count], [false, 'missing', 0]);

      // Case C: 1 enabled corrupt cookie (0 healthy enabled siblings) -> MUST set misconfigured: true
      activePool = [
        { id: 3, workspace_id: 1, label: 'Enabled Corrupt', cookie_enc: encBad, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }
      ];
      const resC = await app.inject({ method: 'GET', url: '/api/workspaces/cookies', headers: AUTH_HDR(1) });
      assert.equal(resC.statusCode, 200);
      assert.deepEqual([resC.json().misconfigured, resC.json().has_cookie, resC.json().cookie_health, resC.json().error_code, resC.json().healthy_count, resC.json().expired_count], [true, false, 'decrypt_failed', 'SECRET_DECRYPT_FAILED', 0, 1]);

      // Live-decrypt parity on GET /api/workspaces/settings: must NEVER report contradictory misconfigured:true + healthy_count:1
      const setC = (await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: AUTH_HDR(1) })).json();
      assert.deepEqual(
        [setC.cookie_status.misconfigured, setC.cookie_status.has_cookie, setC.cookie_status.cookie_health, setC.cookie_status.healthy_count, setC.cookie_status.expired_count, setC.zone_a_guard.healthy_count, setC.zone_a_guard.expired_count],
        [true, false, 'decrypt_failed', 0, 1, 0, 1],
        'Case C: /settings cookie_status & zone_a_guard must match /cookies live-decrypt counters on key rotation/mismatch'
      );

      // All 4 retired singular /api/workspaces/cookie* routes never return 200
      for (const [method, url] of [
        ['GET', '/api/workspaces/cookie'],
        ['POST', '/api/workspaces/cookie'],
        ['DELETE', '/api/workspaces/cookie'],
        ['POST', '/api/workspaces/cookie/test']
      ]) {
        const rr = await app.inject({ method, url, headers: AUTH_HDR(1), ...(method === 'POST' ? { payload: '{}' } : {}) });
        assert.ok([400, 404, 405].includes(rr.statusCode), `Retired ${method} ${url} must not return 200 (got ${rr.statusCode})`);
      }

      // Lean Option A1 GET /api/workspaces/settings strictly 5 top-level keys
      const setRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: AUTH_HDR(1) });
      assert.equal(setRes.statusCode, 200);
      const setBody = setRes.json();
      assert.deepEqual(Object.keys(setBody).sort(), ['cookie_status', 'settings', 'success', 'workspace_id', 'zone_a_guard']);
      for (const dropped of ['execution_mode', 'related_pins_status', 'default_taxonomy_refresh_days', 'has_cookie', 'cookie_health']) {
        assert.equal(dropped in setBody.settings, false, `Lean settings must omit retired/duplicated key ${dropped}`);
      }
    } finally {
      console.error = origErr;
      await app.close();
    }
  });

  it('locks Option B2 resolveEffectiveExecutionMode and Migration 004 DDL invariants', async () => {
    const prodEnv = { NODE_ENV: 'production', PAE_ALLOW_DIRECT_EXECUTION: '' };
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: null, env: prodEnv }), 'fleet');
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: 'auto', env: prodEnv }), 'fleet');
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: 'direct', env: prodEnv }), 'fleet', 'Prod must force fleet on requestedMode=direct');
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: 'direct', allowBoundedDirect: true, env: prodEnv }), 'direct', 'Bounded zero-cookie allowBoundedDirect permitted in prod');
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: 'direct', env: { NODE_ENV: 'production', PAE_ALLOW_DIRECT_EXECUTION: '1' } }), 'direct');
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: 'direct', env: { NODE_ENV: 'test', PAE_ALLOW_DIRECT_EXECUTION: '' } }), 'direct');
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: 'fleet', allowBoundedDirect: true, env: { NODE_ENV: 'test' } }), 'fleet');
    for (const bad of ['invalid', 'vps', 123, { mode: 'direct' }]) {
      assert.throws(() => resolveEffectiveExecutionMode({ requestedMode: bad, env: prodEnv }), (e) => e.status === 400);
    }

    // Migration 004 LF-only, 0 BOM, strictly transactional, autovacuum 0.02/0.01 & dropped columns
    const raw004 = await loadMigrationBytes('004_settings_ssot_and_autovacuum.sql');
    assert.equal(raw004.filter((b) => b === 13).length, 0, '004 must have 0 CR bytes');
    assert.equal(raw004[0] === 0xef && raw004[1] === 0xbb && raw004[2] === 0xbf, false, '004 must have 0 UTF-8 BOM');
    const txt004 = raw004.toString('utf8');
    const val004 = validateMigrationContent({ version: '004', filename: '004_settings_ssot_and_autovacuum.sql', numericPrefix: 4 }, txt004);
    assert.deepEqual([val004.valid, val004.hasConcurrently], [true, false]);
    const stmts004 = splitSqlStatements(txt004.replace(/^\s*--.*$/gm, '')).join('\n');
    for (const tok of [
      "extraction_targets ? 'default_taxonomy_refresh_days'",
      "- 'related_pins' - 'default_taxonomy_refresh_days'",
      'DROP CONSTRAINT IF EXISTS chk_ws_settings_exec_mode',
      'DROP COLUMN IF EXISTS last_watchlist_poll_at',
      'DROP COLUMN IF EXISTS last_discovery_run_at',
      'DROP COLUMN IF EXISTS execution_mode',
      'ALTER TABLE public.universal_master_pins SET',
      'ALTER TABLE public.pins_daily_metrics SET',
      'autovacuum_vacuum_scale_factor = 0.02',
      'autovacuum_analyze_scale_factor = 0.01'
    ]) {
      assert.ok(stmts004.includes(tok), `004_settings_ssot_and_autovacuum.sql missing required DDL: ${tok}`);
    }
    assert.equal(/ALTER TABLE\s+public\.newborn_runs/i.test(stmts004), false, '004 must preserve newborn_runs.execution_mode audit column');

    // extractExtraExtractionTargetKeys enforces strict LIVE_EXTRACTION_TARGET_KEYS allowlist (drops retired & unknown keys)
    assert.deepEqual(
      extractExtraExtractionTargetKeys({
        default_taxonomy_refresh_days: 14,
        related_pins: { target_pins: 300 },
        dismissed_creator_handles: ['spam_user'],
        custom_flag: true,
        taxonomy_refresh_days: 14,
        taxonomy_scope_include_related: false
      }),
      { taxonomy_refresh_days: 14, taxonomy_scope_include_related: false }
    );
  });
});

describe('141.4 [Lock P2-1] Overnight GitHub Workflow Dispatch Input & Choice Contract Parity', () => {
  it('accepts trigger_source=overnight and force_refresh across all overnight workflows while rejecting undeclared/invalid inputs', async () => {
    const overnightWorkflows = [
      'crawler-pipeline.yml',
      'keyword-intelligence-velocity.yml',
      'taxonomy-harvester.yml',
      'creator-profile-metrics.yml',
      'domain-intelligence.yml'
    ];
    for (const wf of overnightWorkflows) {
      assert.equal(validateWorkflowChoiceInputs(wf, { trigger_source: 'overnight' }).ok, true, `${wf} must accept trigger_source=overnight`);
      const badChoice = validateWorkflowChoiceInputs(wf, { trigger_source: 'bogus_lane' });
      assert.deepEqual([badChoice.ok, badChoice.status], [false, 400], `${wf} must reject invalid trigger_source choice`);
    }

    const posted = [];
    const env = { GITHUB_TOKEN: 'ghs_test_token', GITHUB_REPOSITORY: 'owner/repo' };
    await withMockedGlobalFetch(async (url, init) => {
      posted.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    }, async () => {
      const cpRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'crawler-pipeline.yml',
        inputs: { crawl_mode: 'discovery', force_refresh: false, trigger_source: 'overnight' }
      });
      assert.equal(cpRes.ok, true, `crawler-pipeline.yml dispatch rejected: ${cpRes.error}`);

      const kwRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        inputs: { target_keyword: 'all', force_refresh: true, trigger_source: 'overnight' }
      });
      assert.equal(kwRes.ok, true, `keyword-intelligence-velocity.yml dispatch rejected: ${kwRes.error}`);

      const badUndeclared = await dispatchGitHubWorkflow(env, {
        workflowFile: 'crawler-pipeline.yml',
        inputs: { trigger_source: 'overnight', undeclared_knob: '1' }
      });
      assert.deepEqual([badUndeclared.ok, badUndeclared.status], [false, 400]);
    });

    assert.equal(posted.length, 2);
    assert.deepEqual(posted[0].body.inputs, { crawl_mode: 'discovery', force_refresh: 'false', trigger_source: 'overnight' });
    assert.deepEqual(posted[1].body.inputs, { target_keyword: 'all', force_refresh: 'true', trigger_source: 'overnight' });
  });
});
