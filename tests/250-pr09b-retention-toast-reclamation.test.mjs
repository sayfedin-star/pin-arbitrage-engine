/**
 * tests/250-pr09b-retention-toast-reclamation.test.mjs
 *
 * PR-09B Offline Behavioral Suite (`<= 490 NL`, LF-only, 0 BOM, 0 public IPv4):
 *  1. `collectDiskTelemetry` TOAST/dead-tuple mapping, 2-query singleflight cache & fatal `42P01` rethrow.
 *  2. `GET /api/workspaces/storage` 3-key envelope, `WS1 !== WS2` `promoted_ads` & zero bleed to `/api/health`.
 *  3. Class A 8-counter dryRun/live parity, 24h phase1b_work_batches TTL, 7d vs 30d promoted TTL, Class B 2-branch `UNION ALL` & Class C SQL contracts.
 *  4. `/settings` UI Storage & Retention parity + SSR/Alpine template audit.
 *  5. Unified per-workspace & cross-process advisory locks + non-blocking `clear-promoted` modes (`0` retries on `55P03`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { collectDiskTelemetry } from '../src/db/disk-telemetry.mjs';
import { RETENTION_LOCK_CLASS_ID, acquireRetentionLock, isRetentionBusyInProcess } from '../src/modules/system/retention-locks.mjs';
import { readWorkspacePromotedAdsTelemetry } from '../src/modules/system/promoted-reclamation.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import { EPHEMERAL_SERP_RETENTION_DAYS, DISABLED_PROMOTED_SERP_RETENTION_DAYS, deleteInactivePromotedPinsBatch } from '../src/modules/system/retention-pruner-class-a-queries.mjs';
import { deleteDisplacedSerpPositionsBatch } from '../src/modules/system/retention-pruner-queries.mjs';
import { prunePinsDailyMetricsBatch } from '../src/modules/system/retention-pruner-pdm-queries.mjs';
import { pruneKeywordPopularPinsHistoryBatch, pruneCompetitorHistorySnapshotsBatch } from '../src/modules/system/retention-pruner-shared-queries.mjs';
import { runMaintenanceRetention } from '../scripts/maintenance-retention.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { TWO_WORKSPACES_FIXTURE, TEST_API_KEY, createMockSql, makeTestApp, makeWsHeaders, okJson } from './helpers/mock-harness.mjs';

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const pgErr = (code, message) => Object.assign(new Error(message), { code });
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

async function withCapturedConsole(fn) {
  const [logs, warns, origLog, origWarn] = [[], [], console.log, console.warn];
  console.log = (...a) => logs.push(a.map(String).join(' '));
  console.warn = (...a) => warns.push(a.map(String).join(' '));
  try { return { result: await fn(), logs, warns }; } finally { console.log = origLog; console.warn = origWarn; }
}

function makeReservedPoolSql(rootHandler, reserveHandler) {
  const sql = createMockSql(rootHandler);
  const reserveState = { reserveCalls: 0, releaseCalls: 0, connCalls: [] };
  sql.reserve = async () => {
    reserveState.reserveCalls += 1;
    const conn = createMockSql(reserveHandler);
    conn.release = () => { reserveState.releaseCalls += 1; };
    reserveState.connCalls.push(conn.calls);
    return conn;
  };
  return { sql, reserveState };
}

describe('250.1 collectDiskTelemetry TOAST/Dead-Tuple Mapping, Singleflight Cache & Fatal 42P01 Rethrow', () => {
  it('maps exact toast_bytes & dead_tuples, coerces omitted/0 TOAST, coalesces 2 SQL queries, deep-clones & rethrows 42P01', async () => {
    let [clockMs, statfsCalls] = [1_820_000_000_000, 0];
    const gate = deferred();
    const statfsFn = async () => { statfsCalls += 1; await gate.promise; return { bsize: 4096, blocks: 1000, bavail: 400 }; };
    const sql = createMockSql((q) => {
      if (/pg_database_size/i.test(q)) return [{ database_size_bytes: '42000000' }];
      if (/pg_total_relation_size/i.test(q)) {
        return [
          { table_name: 'keyword_serp_promoted_pins', total_bytes: '9000000', table_bytes: '2000000', toast_bytes: '5500000', index_bytes: '1500000', estimated_rows: '4200', dead_tuples: '380' },
          { table_name: 'pins_daily_metrics', total_bytes: '4000000', table_bytes: '2800000', toast_bytes: '0', index_bytes: '1200000', estimated_rows: '10000', dead_tuples: '0' },
          { table_name: 'legacy_mock_table', total_bytes: '3000000', table_bytes: '2000000', index_bytes: '1000000', estimated_rows: '500' }
        ];
      }
      return [];
    });

    const opts = { sql, env: {}, platform: 'linux', statfsPath: '/data', statfsFn, nowFn: () => clockMs, cacheTtlMs: 20_000 };
    const inflight = Promise.all([collectDiskTelemetry(opts), collectDiskTelemetry(opts), collectDiskTelemetry(opts), collectDiskTelemetry(opts)]);
    await new Promise((r) => setTimeout(r, 10));
    gate.resolve();
    const [s0, s1] = await inflight;

    assert.deepEqual([statfsCalls, sql.calls.length, s0.database_size_bytes], [1, 2, 42_000_000]);
    const topSql = sql.calls[1].sql;
    assert.match(topSql, /pg_table_size\(c\.oid\)\s*-\s*CASE WHEN c\.reltoastrelid <> 0[\s\S]*AS table_bytes/i);
    assert.match(topSql, /CASE WHEN c\.reltoastrelid <> 0[\s\S]*AS toast_bytes/i);
    assert.match(topSql, /COALESCE\(st\.n_dead_tup,\s*0\)::bigint AS dead_tuples[\s\S]*LEFT JOIN pg_stat_user_tables st ON st\.relid = c\.oid/i);

    assert.deepEqual(
      s0.top_tables.map((t) => [t.table_name, t.table_bytes, t.toast_bytes, t.index_bytes, t.dead_tuples]),
      [
        ['keyword_serp_promoted_pins', 2_000_000, 5_500_000, 1_500_000, 380],
        ['pins_daily_metrics', 2_800_000, 0, 1_200_000, 0],
        ['legacy_mock_table', 2_000_000, 0, 1_000_000, 0]
      ]
    );
    for (const t of s0.top_tables) assert.equal(t.table_bytes + t.toast_bytes + t.index_bytes, t.total_bytes, `${t.table_name} sum`);

    // Deep-cloned snapshot isolation across sibling callers & warm TTL cache
    s0.top_tables[0].toast_bytes = 999;
    s0.top_tables.push({ table_name: 'poisoned' });
    s0.thresholds.warning_pct = 1;
    s0.promoted_ads = { leak: true };
    clockMs += 5_000;
    const warm = await collectDiskTelemetry(opts);
    assert.deepEqual([statfsCalls, sql.calls.length], [1, 2]);
    assert.deepEqual([s1.top_tables.length, s1.top_tables[0].toast_bytes, s1.thresholds.warning_pct], [3, 5_500_000, 70]);
    assert.deepEqual([warm.top_tables.length, warm.top_tables[0].toast_bytes, warm.thresholds.warning_pct, hasOwn(warm, 'promoted_ads')], [3, 5_500_000, 70, false]);

    // Fatal PG SQLSTATE 42P01 rethrows immediately (never swallowed)
    const fatalSql = createMockSql(() => { throw pgErr('42P01', 'relation "pg_stat_user_tables" does not exist'); });
    await assert.rejects(() => collectDiskTelemetry({ sql: fatalSql, env: {}, statfsFn: async () => ({ bsize: 4096, blocks: 100, bavail: 50 }), forceRefresh: true }), (e) => e?.code === '42P01');
    await assert.rejects(() => readWorkspacePromotedAdsTelemetry(fatalSql, 1), (e) => e?.code === '42P01');
  });
});

describe('250.2 GET /api/workspaces/storage 3-Key Envelope & Cross-Workspace Isolation', () => {
  it('enforces 3-key envelope, WS1 !== WS2 disk.promoted_ads & zero cache bleed into collectDiskTelemetry or /api/health', async () => {
    let dbSizeQueries = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/SELECT 1 as alive/i.test(q)) return [{ alive: 1 }];
      if (/pg_database_size/i.test(q)) { dbSizeQueries += 1; return [{ database_size_bytes: 25_000_000 }]; }
      if (/pg_class c/i.test(q)) return [{ table_name: 'keyword_serp_promoted_pins', total_bytes: 8_000_000, table_bytes: 2_000_000, toast_bytes: 5_000_000, index_bytes: 1_000_000, estimated_rows: 1200, dead_tuples: 95 }];
      if (/WITH ws_promoted AS/i.test(q)) {
        return vals[0] === 1
          ? [{ capture_enabled: false, residual_rows: 140, phantom_campaign_count: 3, estimated_bytes: 3_500_000 }]
          : [{ capture_enabled: true, residual_rows: 0, phantom_campaign_count: 0, estimated_bytes: 9999 }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const r1 = await app.inject({ method: 'GET', url: '/api/workspaces/storage', headers: makeWsHeaders(1) });
      const r2 = await app.inject({ method: 'GET', url: '/api/workspaces/storage', headers: makeWsHeaders(2) });
      assert.deepEqual([r1.statusCode, r2.statusCode], [200, 200]);
      assert.match(String(r1.headers['cache-control'] || ''), /no-store/i);

      const [b1, b2] = [r1.json(), r2.json()];
      assert.deepEqual(Object.keys(b1).sort(), ['disk', 'success', 'workspace_id']);
      assert.deepEqual(Object.keys(b2).sort(), ['disk', 'success', 'workspace_id']);
      assert.deepEqual([b1.success, b1.workspace_id, b2.success, b2.workspace_id], [true, 1, true, 2]);
      assert.deepEqual(b1.disk.promoted_ads, { capture_enabled: false, residual_rows: 140, phantom_campaign_count: 3, estimated_bytes: 3_500_000 });
      assert.deepEqual(b2.disk.promoted_ads, { capture_enabled: true, residual_rows: 0, phantom_campaign_count: 0, estimated_bytes: 0 });
      assert.notDeepEqual(b1.disk.promoted_ads, b2.disk.promoted_ads);
      assert.deepEqual([b1.disk.top_tables[0].toast_bytes, b1.disk.top_tables[0].dead_tuples], [5_000_000, 95]);

      const promSql = sql.calls.find((c) => /WITH ws_promoted AS/i.test(c.sql))?.sql || '';
      assert.match(promSql, /pc\.reltuples FROM pg_catalog\.pg_class pc[\s\S]*WHEN wp\.est_total_rows > 0 THEN ROUND\(wp\.est_total_rows\)::bigint[\s\S]*ELSE \(SELECT COUNT\(\*\)::bigint FROM public\.keyword_serp_promoted_pins\)/i);
      assert.equal(hasOwn(await collectDiskTelemetry({ sql, env: {} }), 'promoted_ads'), false);

      const healthRes = await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(healthRes.statusCode, 200, healthRes.body);
      const hb = healthRes.json();
      assert.equal(hasOwn(hb.disk, 'promoted_ads'), false, '/api/health must omit promoted_ads');
      assert.deepEqual([hb.disk.top_tables[0].toast_bytes, hb.disk.top_tables[0].dead_tuples, dbSizeQueries], [5_000_000, 95, 1]);
    } finally { await app.close(); }
  });
});

describe('250.3 Class A Dry-Run Parity, 7d vs 30d Promoted TTL & Class B/C SQL Contracts', () => {
  it('enforces 1:1 global dryRun vs live parity across all 8 Class A counters (incl. 24h phase1b_work_batches), 0 dryRun writes, Purged log guard & total math', async () => {
    const makeRows = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1 }));
    const makeParitySql = (trendsCount = 11) => createMockSql((q) => {
      if (/candidate_pdm/i.test(q)) return [{ affected_count: 10, scanned_count: 10, last_recorded_date: null, last_pin_id: null }];
      if (/candidate_kpph/i.test(q)) return [{ affected_count: 7, scanned_count: 7, last_recorded_date: null }];
      if (/candidate_chs/i.test(q)) return [{ affected_count: 3, scanned_count: 3, last_recorded_date: null }];
      if (/FROM workspace_settings[\s\S]*retention_enabled = TRUE/i.test(q) && !/JOIN LATERAL|DELETE FROM|UPDATE /i.test(q)) {
        return [{ workspace_id: 1, retention_days: 95 }];
      }
      if (/FROM trends_cache/i.test(q)) return /SELECT COUNT\(\*\)::int AS cnt/i.test(q) ? [{ cnt: trendsCount }] : makeRows(trendsCount);
      if (/FROM pinterest_interest_taxonomy/i.test(q)) return /SELECT COUNT\(\*\)::int AS cnt/i.test(q) ? [{ cnt: 7 }] : makeRows(7);
      if (/workspace_keywords/i.test(q) && /intake_batches/i.test(q)) return /SELECT COUNT\(\*\)::int AS cnt/i.test(q) ? [{ cnt: 5 }] : makeRows(5);
      if (/tracked_keywords/i.test(q) && /intake_ws_/i.test(q)) return /SELECT COUNT\(\*\)::int AS cnt/i.test(q) ? [{ cnt: 4 }] : makeRows(4);
      if (/keyword_serp_guest_unresolved/i.test(q)) return /COALESCE\(SUM\(d\.cnt\),\s*0\)::int AS cnt/i.test(q) ? [{ cnt: 9 }] : makeRows(9);
      if (/keyword_serp_promoted_pins/i.test(q)) return /COALESCE\(SUM\(d\.cnt\),\s*0\)::int AS cnt/i.test(q) ? [{ cnt: 13 }] : makeRows(13);
      if (/phase1b_work_batches/i.test(q)) return /SELECT COUNT\(\*\)::int AS cnt/i.test(q) ? [{ cnt: 6 }] : makeRows(6);
      if (/FROM competitor_profiles cp/i.test(q)) return /cp\.id = ANY\(/i.test(q) ? [] : [{ id: 101 }, { id: 102 }, { id: 103 }];
      if (/keyword_serp_daily_history/i.test(q)) return /AS cnt/i.test(q) ? [{ cnt: 6 }] : makeRows(6);
      if (/keyword_expansions/i.test(q)) return /AS cnt/i.test(q) ? [{ cnt: 4 }] : makeRows(4);
      if (/keyword_serp_positions/i.test(q)) return /AS cnt/i.test(q) ? [{ cnt: 8 }] : makeRows(8);
      if (/workspace_newborn_pins/i.test(q)) return /AS cnt/i.test(q) ? [{ cnt: 5 }] : makeRows(5);
      if (/newborn_runs/i.test(q)) return /AS cnt/i.test(q) ? [{ cnt: 2 }] : makeRows(2);
      return [];
    });

    const drySql = makeParitySql(11);
    const dryRunOut = await withCapturedConsole(() => runTelemetryRetentionPruner(drySql, { dryRun: true, concurrency: 1 }));
    const liveSql = makeParitySql(11);
    const liveRunOut = await withCapturedConsole(() => runTelemetryRetentionPruner(liveSql, { dryRun: false, concurrency: 1 }));
    const zeroTrendsOut = await withCapturedConsole(() => runTelemetryRetentionPruner(makeParitySql(0), { dryRun: false, concurrency: 1 }));

    const [dryRes, liveRes] = [dryRunOut.result, liveRunOut.result];
    assert.deepEqual(drySql.calls.filter((c) => /\b(?:DELETE\s+FROM|UPDATE\s+\w+|FOR\s+UPDATE)\b/i.test(c.sql)), [], 'dryRun must issue 0 writes');
    assert.ok(liveSql.calls.some((c) => /\bDELETE\s+FROM\s+trends_cache\b/i.test(c.sql)));
    assert.ok(liveSql.calls.some((c) => /\bUPDATE\s+workspace_keywords\b/i.test(c.sql)));

    const expectedClassA = {
      trends_cache: 11, pinterest_interest_taxonomy: 7, workspace_keywords_intake_batches: 5,
      tracked_keywords_intake_meta: 4, keyword_serp_guest_unresolved: 9, keyword_serp_promoted_pins: 13, phase1b_work_batches: 6, orphaned_creators: 3
    };
    assert.deepEqual(dryRes.classes.class_a, expectedClassA);
    assert.deepEqual(liveRes.classes.class_a, expectedClassA);
    assert.deepEqual(dryRes.classes, liveRes.classes);
    assert.deepEqual(dryRes.totals, liveRes.totals);
    assert.equal(dryRes.totals.class_a + dryRes.totals.class_b + dryRes.totals.class_c, dryRes.totals.total);
    assert.deepEqual([dryRes.totals.class_a, dryRes.totals.class_b, dryRes.totals.class_c, dryRes.totals.total, dryRes.totals.nullified], [58, 20, 20, 98, 5]);
    assert.deepEqual([
      dryRunOut.logs.some((l) => l.includes('Purged ')),
      liveRunOut.logs.some((l) => l.includes('Purged 11 expired trends cache entries.')),
      zeroTrendsOut.logs.some((l) => l.includes('Purged '))
    ], [false, true, false]);
  });

  it('verifies 7d vs 30d promoted TTL branching, disjoint 2-branch Class B UNION ALL & Class C single-eval SQL symmetry', async () => {
    assert.deepEqual([DISABLED_PROMOTED_SERP_RETENTION_DAYS, EPHEMERAL_SERP_RETENTION_DAYS], [7, 30]);

    for (const [wid, dryRun] of [[null, true], [null, false], [2, true], [2, false]]) {
      const s = createMockSql(() => []);
      await deleteInactivePromotedPinsBatch(s, { workspaceId: wid, dryRun });
      const { sql: q, values } = s.calls[0];
      assert.match(q, /LEFT JOIN workspace_settings ws ON ws\.workspace_id = w\.id[\s\S]*UNION ALL/i);
      const b1 = q.match(/kspp\.is_active_latest = FALSE[\s\S]*?CASE WHEN COALESCE\(ws\.capture_promoted_ads,\s*FALSE\) = FALSE THEN \$(\d+)::int ELSE \$(\d+)::int END/i);
      assert.ok(b1 && values[Number(b1[1]) - 1] === 7 && values[Number(b1[2]) - 1] === 30);
      const b2 = q.match(/kspp\.is_active_latest = TRUE[\s\S]*?COALESCE\(ws\.capture_promoted_ads,\s*FALSE\) = FALSE[\s\S]*?\$(\d+)::int \* INTERVAL '1 day'/i);
      assert.ok(b2 && values[Number(b2[1]) - 1] === 7);
      if (!dryRun) {
        assert.match(q, /COALESCE\(ws\.capture_promoted_ads,\s*FALSE\) = FALSE AS capture_off/i);
        const epq = q.match(/\(target\.is_active_latest = FALSE OR d\.capture_off\)[\s\S]*?CASE WHEN d\.capture_off THEN \$(\d+)::int ELSE \$(\d+)::int END/i);
        assert.ok(epq && values[Number(epq[1]) - 1] === 7 && values[Number(epq[2]) - 1] === 30);
      }
    }

    for (const [wid, dryRun] of [[null, true], [null, false], [1, true], [2, false]]) {
      const s = createMockSql(() => []);
      await deleteDisplacedSerpPositionsBatch(s, { workspaceId: wid, retentionDays: 95, dryRun });
      const q = s.calls[0].sql;
      assert.equal(/COALESCE\(\s*(?:ksp|target)\.displaced_date/i.test(q), false, '0 COALESCE(displaced_date, ...)');
      assert.match(q, /ksp\.is_displaced = TRUE[\s\S]*?ksp\.displaced_date < NOW\(\) -[\s\S]*?UNION ALL[\s\S]*?ksp\.is_displaced = TRUE[\s\S]*?ksp\.displaced_date IS NULL AND ksp\.updated_at < NOW\(\) -/i);
      if (wid !== null) {
        assert.match(q, /ksp\.workspace_id = \$1/i);
        assert.equal(/FROM workspace_settings/i.test(q), false);
      } else {
        assert.match(q, /FROM workspace_settings ws[\s\S]*?JOIN LATERAL[\s\S]*?ws\.retention_enabled = TRUE/i);
      }
      if (!dryRun) assert.match(q, /DELETE FROM keyword_serp_positions target[\s\S]*?target\.is_displaced = TRUE/i);
    }

    const classCSpecs = [
      { name: 'pdm', fn: prunePinsDailyMetricsBatch, evalCte: 'pin_eval', alias: 'pe', anchor: 'p_anchor', offset0: true },
      { name: 'kpph', fn: pruneKeywordPopularPinsHistoryBatch, evalCte: 'kpph_eval', alias: 'ke', anchor: 'k_anchor', offset0: true },
      { name: 'chs', fn: pruneCompetitorHistorySnapshotsBatch, evalCte: 'comp_eval', alias: 'ce', anchor: 'c_anchor', offset0: false }
    ];
    for (const spec of classCSpecs) {
      const runSql = async (opts) => { const s = createMockSql(() => []); await spec.fn(s, opts); return s.calls[0]; };
      const [gLive, w1Dry, w2Dry, w1Live, w2Live] = await Promise.all([
        runSql({ workspaceId: null, minCutoffDays: 95, dryRun: false }),
        runSql({ workspaceId: 1, retentionDays: 95, dryRun: true }),
        runSql({ workspaceId: 2, retentionDays: 95, dryRun: true }),
        runSql({ workspaceId: 1, retentionDays: 95, dryRun: false }),
        runSql({ workspaceId: 2, retentionDays: 95, dryRun: false })
      ]);
      assert.deepEqual([w1Dry.sql, w1Live.sql], [w2Dry.sql, w2Live.sql], `${spec.name} WS1 === WS2 symmetry`);
      assert.notDeepEqual(w1Live.values, w2Live.values);
      for (const q of [gLive.sql, w1Dry.sql, w1Live.sql]) {
        assert.match(q, new RegExp(`${spec.evalCte} AS MATERIALIZED`, 'i'));
        assert.equal(/\b(?:pin_policy|kw_policy|comp_policy|protected_rows)\b/i.test(q), false);
        assert.match(q, new RegExp(`LEFT JOIN LATERAL[\\s\\S]*?${spec.anchor} ON TRUE`, 'i'));
        assert.match(q, new RegExp(`ARRAY_AGG\\(DISTINCT ${spec.anchor}\\.recorded_date\\)[\\s\\S]*?AS protected_dates`, 'i'));
        assert.match(q, new RegExp(`JOIN ${spec.evalCte} ${spec.alias}[\\s\\S]*?NOT \\(c\\.recorded_date = ANY\\(${spec.alias}\\.protected_dates\\)\\)`, 'i'));
      }
      if (spec.offset0) {
        assert.match(w1Live.sql, /ORDER BY[\s\S]*?OFFSET 0\s*\) cand[\s\S]*?WHERE \(\(SELECT jsonb_object_agg\(/i);
        assert.equal(/cand\.(?:pin_id|keyword_id)\s+IN\s*\(\s*SELECT/i.test(w1Live.sql), false, `${spec.name}: 0 spill-reordering Semi-Join on cand`);
      }
      if (spec.name === 'pdm') {
        assert.deepEqual([/(?:pin_id|seed_pin_id|entity_key)::text/i.test(gLive.sql), /(?:pin_id|seed_pin_id|entity_key)::text/i.test(w1Live.sql)], [false, false]);
        assert.match(w1Live.sql, /ww\.entity_key::varchar\(64\) AS pin_id/i);
      }
    }
  });
});

describe('250.4 /settings UI Storage & Retention Parity + SSR/Alpine Audit', () => {
  it('passes Alpine binding audit and verifies formatTopTableMeta, 3-class grid/breakdown, residual bloat banner & clear-promoted refresh', async () => {
    const html = getSettingsPageHtml();
    for (const marker of [
      'Top 5 PostgreSQL Tables (Data + TOAST + Indexes)', 'sm:grid-cols-3',
      'Class A · Ephemeral SERP Cleanup', 'Class B · Workspace History', 'Class C · Exclusive Shared History',
      'retentionPruneResult.totals?.nullified', 'hasResidualPromotedBloat()', 'clearPromotedResult.reclamation_mode'
    ]) assert.ok(html.includes(marker), `SSR missing marker: ${marker}`);

    let cleared = false;
    const requests = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('settings').code,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings',
      fetchImpl: async (url, opts = {}) => {
        const [u, method] = [String(url), String(opts.method || 'GET').toUpperCase()];
        requests.push(`${method} ${u}`);
        if (u === '/api/workspaces/storage' && method === 'GET') {
          return okJson({
            success: true, workspace_id: 1,
            disk: {
              available: true, mount_path: '/data', total_bytes: 100e9, used_bytes: 40e9, free_bytes: 60e9,
              usage_pct: 40, alert_level: 'ok', thresholds: { warning_pct: 70, critical_pct: 85 }, database_size_bytes: 25e6,
              top_tables: [{ table_name: 'keyword_serp_promoted_pins', total_bytes: 8 * 1024 * 1024, table_bytes: 2 * 1024 * 1024, toast_bytes: 5 * 1024 * 1024, index_bytes: 1024 * 1024, estimated_rows: 4200, dead_tuples: 380 }],
              promoted_ads: cleared
                ? { capture_enabled: false, residual_rows: 0, phantom_campaign_count: 0, estimated_bytes: 0 }
                : { capture_enabled: false, residual_rows: 15, phantom_campaign_count: 2, estimated_bytes: 512 * 1024 }
            }
          });
        }
        if (u === '/api/workspaces/retention/clear-promoted' && method === 'POST') {
          cleared = true;
          return okJson({ success: true, workspace_id: 1, deleted_count: 15, batches: 1, budget_exhausted: false, folder_stats_reset: 2, reclamation_mode: 'truncated', vacuum_status: 'completed' });
        }
        return okJson({ success: true });
      }
    });
    const vm = rig.appInstance;
    assertAlpineTemplateBindings({
      html, appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'settings-pr09b-250'
    });

    assert.equal(vm.formatTopTableMeta({ estimated_rows: 4200, table_bytes: 2 * 1024 * 1024, toast_bytes: 5 * 1024 * 1024, index_bytes: 1024 * 1024, dead_tuples: 380 }), '~4,200 rows · table 2.0 MB · toast 5.0 MB · idx 1.0 MB · dead 380');
    const metaClean = vm.formatTopTableMeta({ estimated_rows: 1000, table_bytes: 1024 * 1024, toast_bytes: 0, index_bytes: 512 * 1024, dead_tuples: 0 });
    assert.deepEqual([metaClean, metaClean.includes('dead')], ['~1,000 rows · table 1.0 MB · toast 0 B · idx 512 KB', false]);

    const pruneSample = {
      retention_days: 95,
      classes: { class_a: { keyword_serp_promoted_pins: 10, keyword_serp_guest_unresolved: 5, trends_cache: 0 }, class_b: { keyword_serp_positions: 8, newborn_runs: 0 }, class_c: { pins_daily_metrics: 5 } },
      totals: { class_a: 15, class_b: 8, class_c: 5, total: 28, nullified: 4 }
    };
    assert.equal(vm.formatPruneBreakdown(pruneSample), 'keyword_serp_promoted_pins: 10 · keyword_serp_guest_unresolved: 5 · keyword_serp_positions: 8 · pins_daily_metrics: 5');
    assert.equal(pruneSample.totals.class_a + pruneSample.totals.class_b + pruneSample.totals.class_c, pruneSample.totals.total);

    await vm.loadStorageTelemetry();
    vm.capturePromotedAds = false;
    assert.equal(vm.hasResidualPromotedBloat(), true);
    assert.match(vm.formatResidualPromotedSummary(), /15 residual promoted ad rows.*512 KB.*2 stale campaign promoted-ad counts/);
    vm.storageDisk.promoted_ads = { capture_enabled: false, residual_rows: 0, phantom_campaign_count: 1, estimated_bytes: 0 };
    assert.equal(vm.hasResidualPromotedBloat(), true);
    assert.match(vm.formatResidualPromotedSummary(), /1 stale campaign promoted-ad count\b/);
    vm.storageDisk.promoted_ads = { capture_enabled: true, residual_rows: 15, phantom_campaign_count: 2, estimated_bytes: 1024 };
    assert.equal(vm.hasResidualPromotedBloat(), false, 'Pre-hydration capture_enabled=true must suppress banner flash');
    vm.storageDisk.promoted_ads = { capture_enabled: false, residual_rows: 15, phantom_campaign_count: 0, estimated_bytes: 1024 };
    assert.equal(vm.hasResidualPromotedBloat(), true);
    vm.capturePromotedAds = true;
    assert.equal(vm.hasResidualPromotedBloat(), false);
    vm.capturePromotedAds = false;
    vm.storageDisk.promoted_ads = { capture_enabled: false, residual_rows: 0, phantom_campaign_count: 0, estimated_bytes: 0 };
    assert.equal(vm.hasResidualPromotedBloat(), false);

    vm.storageDisk.promoted_ads = { capture_enabled: false, residual_rows: 15, phantom_campaign_count: 2, estimated_bytes: 512 * 1024 };
    const invalidatedSlices = [];
    const origInvalidate = rig.win.PAE.invalidateBootstrap;
    rig.win.PAE.invalidateBootstrap = (slice) => { invalidatedSlices.push(slice); return origInvalidate.call(rig.win.PAE, slice); };
    vm.confirmAction = async () => true;
    requests.length = 0;

    await vm.clearWorkspacePromotedAds();
    assert.deepEqual([vm.clearPromotedResult.reclamation_mode, vm.clearPromotedResult.vacuum_status, vm.clearPromotedResult.deleted_count], ['truncated', 'completed', 15]);
    assert.ok(invalidatedSlices.includes('folders'), 'must call invalidateBoot("folders")');
    assert.deepEqual(requests, ['POST /api/workspaces/retention/clear-promoted', 'GET /api/workspaces/storage']);
    assert.equal(vm.hasResidualPromotedBloat(), false);
  });
});

describe('250.5 Unified Concurrency Locks & Non-Blocking clear-promoted Modes', () => {
  it('enforces per-workspace cross-route 409 lock (WS1 blocked on prune & clear-promoted while WS2 succeeds 200 concurrently)', async () => {
    let holdWs1 = true;
    const ws1Gate = deferred();
    const sql = createMockSql(async (q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM workspace_settings/i.test(q) && !/JOIN LATERAL/i.test(q)) return [{ retention_enabled: true, retention_days: 95 }];
      if (/keyword_serp_promoted_pins/i.test(q) && vals[0] === 1 && holdWs1) { holdWs1 = false; await ws1Gate.promise; }
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) return [{ deleted_count: 0 }];
      return [];
    });
    const app = makeTestApp({ sql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '0' } });
    try {
      const activeWs1Prune = app.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1), payload: JSON.stringify({ dry_run: true, retention_days: 95 }) });
      await new Promise((r) => setTimeout(r, 20));
      const [ws1Prune409, ws1Clear409, ws2Prune200, ws2Clear200] = await Promise.all([
        app.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1), payload: JSON.stringify({ dry_run: true, retention_days: 95 }) }),
        app.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(1), payload: {} }),
        app.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(2), payload: JSON.stringify({ dry_run: true, retention_days: 95 }) }),
        app.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {} })
      ]);
      assert.deepEqual([ws1Prune409.statusCode, ws1Prune409.json().code, ws1Prune409.headers['retry-after']], [409, 'PRUNE_IN_PROGRESS', '5']);
      assert.deepEqual([ws1Clear409.statusCode, ws1Clear409.json().code, ws1Clear409.headers['retry-after']], [409, 'CLEAR_PROMOTED_IN_PROGRESS', '5']);
      assert.deepEqual([ws2Prune200.statusCode, ws2Prune200.json().workspace_id, ws2Clear200.statusCode, ws2Clear200.json().workspace_id], [200, 2, 200, 2]);
      ws1Gate.resolve();
      assert.equal((await activeWs1Prune).statusCode, 200);
      assert.equal(isRetentionBusyInProcess(sql, 1), false);
    } finally { ws1Gate.resolve(); await app.close(); }

    const raw = createMockSql(() => []);
    const wrapped = Object.assign((...a) => raw(...a), { noRetry: raw });
    const lock1 = await acquireRetentionLock(wrapped, { workspaceId: 1 });
    try {
      assert.deepEqual([lock1.acquired, isRetentionBusyInProcess(wrapped, 1), isRetentionBusyInProcess(raw, 1)], [true, true, true]);
      const dup = await acquireRetentionLock(wrapped, { workspaceId: 1, scopeKey: wrapped });
      assert.deepEqual([dup.acquired, dup.reason, dup.busyWorkspaceId], [false, 'in_process', 1]);
      const lock2 = await acquireRetentionLock(wrapped, { workspaceId: 2 });
      assert.deepEqual([lock2.acquired, isRetentionBusyInProcess(wrapped, 2)], [true, true]);
      await lock2.release();
    } finally { await lock1.release(); }
    assert.deepEqual([isRetentionBusyInProcess(wrapped, 1), isRetentionBusyInProcess(raw, 1)], [false, false]);
  });

  it('returns 409 on HTTP routes & skipped_lock on Stage-6 for pg_try_advisory_lock contention (bare & .reserve() pool with reverse unlock)', async () => {
    const bareSql = createMockSql((q) => (/FROM workspaces/i.test(q) ? TWO_WORKSPACES_FIXTURE : (/pg_try_advisory_lock/i.test(q) ? [{ locked: false }] : [])));
    const bareApp = makeTestApp({ sql: bareSql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '0' } });
    try {
      const p409 = await bareApp.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1), payload: JSON.stringify({ dry_run: true, retention_days: 95 }) });
      const c409 = await bareApp.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(1), payload: {} });
      const { result: stage6Bare } = await withCapturedConsole(() => runMaintenanceRetention({ sql: bareSql, argv: ['--skip-analyze'], env: {} }));
      assert.deepEqual([p409.statusCode, p409.json().code, c409.statusCode, c409.json().code], [409, 'PRUNE_IN_PROGRESS', 409, 'CLEAR_PROMOTED_IN_PROGRESS']);
      assert.deepEqual([stage6Bare.skipped_lock, stage6Bare.prune.skipped_lock, stage6Bare.total_deleted], [true, true, 0]);
    } finally { await bareApp.close(); }

    const { sql: poolSql, reserveState } = makeReservedPoolSql(
      (q) => (/FROM workspaces/i.test(q) ? TWO_WORKSPACES_FIXTURE : []),
      (q, vals) => {
        if (/SELECT id FROM public\.workspaces/i.test(q)) return [{ id: 1 }, { id: 2 }];
        if (/pg_try_advisory_lock/i.test(q)) {
          assert.equal(vals[0], RETENTION_LOCK_CLASS_ID);
          return [{ locked: reserveState.reserveCalls <= 2 ? false : vals[1] !== 2 }];
        }
        return [];
      }
    );
    const poolApp = makeTestApp({ sql: poolSql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '0' } });
    try {
      const rp409 = await poolApp.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1), payload: JSON.stringify({ dry_run: true, retention_days: 95 }) });
      const rc409 = await poolApp.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(1), payload: {} });
      const { result: stage6Pool } = await withCapturedConsole(() => runMaintenanceRetention({ sql: poolSql, argv: ['--skip-analyze'], env: {} }));
      assert.deepEqual([rp409.statusCode, rp409.json().code, rc409.statusCode, rc409.json().code], [409, 'PRUNE_IN_PROGRESS', 409, 'CLEAR_PROMOTED_IN_PROGRESS']);
      assert.deepEqual([stage6Pool.skipped_lock, stage6Pool.prune.skipped_lock, stage6Pool.total_deleted, reserveState.reserveCalls, reserveState.releaseCalls], [true, true, 0, 3, 3]);
      assert.deepEqual(reserveState.connCalls[2].filter((c) => /pg_advisory_unlock/i.test(c.sql)).map((c) => c.values[1]), [1, 0]);
      assert.equal(isRetentionBusyInProcess(poolSql), false);
    } finally { await poolApp.close(); }
  });

  it('exercises all 4 clear-promoted reclamation modes (truncated, vacuumed_shared, vacuumed_busy with 0 55P03 retries & skipped)', async () => {
    const runMode = async ({ deletedCount, hasRows = true, lockErr = null }) => {
      let lockAttempts = 0;
      const sql = createMockSql((q) => {
        if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
        if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) return [{ deleted_count: deletedCount }];
        if (/UPDATE folder_summary_stats/i.test(q)) return [{ folder_id: 7 }];
        if (/LOCK TABLE public\.keyword_serp_promoted_pins IN ACCESS EXCLUSIVE MODE NOWAIT/i.test(q)) {
          lockAttempts += 1;
          if (lockErr) throw lockErr;
          return [];
        }
        if (/SELECT EXISTS[\s\S]*keyword_serp_promoted_pins[\s\S]*AS has_rows/i.test(q)) return [{ has_rows: hasRows }];
        return [];
      });
      const app = makeTestApp({ sql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '0' } });
      try {
        const res = await app.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {} });
        assert.equal(res.statusCode, 200, res.body);
        return {
          body: res.json(), lockAttempts,
          lockTimeoutCall: sql.calls.find((c) => /SET LOCAL lock_timeout = '150ms'/i.test(c.sql)) || null,
          truncateCalls: sql.calls.filter((c) => /TRUNCATE TABLE public\.keyword_serp_promoted_pins/i.test(c.sql)),
          vacuumCalls: sql.calls.filter((c) => /VACUUM \(ANALYZE(?:,\s*TRUNCATE FALSE)?\) public\.keyword_serp_promoted_pins/i.test(c.sql))
        };
      } finally { await app.close(); }
    };

    const mTrunc = await runMode({ deletedCount: 18, hasRows: false });
    assert.deepEqual([mTrunc.body.reclamation_mode, mTrunc.body.vacuum_status, mTrunc.lockAttempts, mTrunc.truncateCalls.length, mTrunc.vacuumCalls.length, mTrunc.lockTimeoutCall?.inTx, mTrunc.truncateCalls[0]?.inTx], ['truncated', 'completed', 1, 1, 0, true, true]);

    const mShared = await runMode({ deletedCount: 18, hasRows: true });
    assert.deepEqual([mShared.body.reclamation_mode, mShared.body.vacuum_status, mShared.lockAttempts, mShared.truncateCalls.length, mShared.vacuumCalls.length, mShared.vacuumCalls[0]?.inTx], ['vacuumed_shared', 'completed', 1, 0, 1, false]);
    assert.match(mShared.vacuumCalls[0].sql.trim(), /^VACUUM \(ANALYZE\) public\.keyword_serp_promoted_pins;$/i);

    const mBusy = await runMode({ deletedCount: 18, lockErr: pgErr('55P03', 'could not obtain lock on relation "keyword_serp_promoted_pins"') });
    assert.deepEqual([mBusy.body.reclamation_mode, mBusy.body.vacuum_status, mBusy.lockAttempts, mBusy.truncateCalls.length, mBusy.vacuumCalls.length, mBusy.vacuumCalls[0]?.inTx], ['vacuumed_busy', 'completed', 1, 0, 1, false]);
    assert.match(mBusy.vacuumCalls[0].sql.trim(), /^VACUUM \(ANALYZE, TRUNCATE FALSE\) public\.keyword_serp_promoted_pins;$/i);

    const mSkip = await runMode({ deletedCount: 0 });
    assert.deepEqual([mSkip.body.deleted_count, mSkip.body.reclamation_mode, mSkip.body.vacuum_status, mSkip.lockAttempts, mSkip.truncateCalls.length, mSkip.vacuumCalls.length], [0, 'skipped', 'skipped', 0, 0, 0]);
  });
});
