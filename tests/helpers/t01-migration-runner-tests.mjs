/**
 * tests/helpers/t01-migration-runner-tests.mjs
 *
 * Suite 01: Migration runner advisory lock, reserved session, CONCURRENTLY, and clean 001 baseline tests.
 */

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import {
  MIGRATION_ADVISORY_LOCK_ID,
  parseCliArgs,
  getMigrationFiles,
  splitSqlStatements,
  validateMigrationContent,
  applyMigration,
  runMigrations,
  listMigrations,
  calculateChecksum
} from '../../scripts/migrate.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../scripts/lib/migrate-cleanup.mjs';
import { loadMigrationBytes } from './mock-harness.mjs';

function buildQueryText(strings) {
  return Array.isArray(strings) ? strings.join('?').replace(/\s+/g, ' ').trim() : String(strings || '');
}

export async function runMigrationAdvisoryLockTests() {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w6-lock-'));
  try {
    await writeFile(path.join(tmpDir, '027a_valid_tx.sql'), 'SELECT 1;\n', 'utf8');

    const events = [];
    let injectedEndCalls = 0;
    const makeSpySql = ({ failApply = false } = {}) => {
      const fn = async (strings, ...values) => {
        const q = buildQueryText(strings);
        events.push({ kind: 'query', q, values });
        return [];
      };
      fn.unsafe = async (stmt) => {
        events.push({ kind: 'unsafe', stmt });
        if (failApply) throw new Error('simulated DDL failure');
        return [];
      };
      fn.begin = async (cb) => {
        events.push({ kind: 'begin' });
        const tx = async (strings, ...values) => {
          events.push({ kind: 'tx_query', q: buildQueryText(strings), values });
          return [];
        };
        tx.unsafe = async (stmt) => {
          events.push({ kind: 'tx_unsafe', stmt });
          if (failApply) throw new Error('simulated tx DDL failure');
          return [];
        };
        await cb(tx);
        events.push({ kind: 'commit' });
      };
      fn.end = async () => { injectedEndCalls++; };
      return fn;
    };

    const res = await runMigrations({ migrationsDir: tmpDir, sqlClient: makeSpySql() });
    assert.equal(res.applied, 1);
    assert.equal(injectedEndCalls, 0);

    const lockIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('pg_advisory_lock'));
    const appliedIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('FROM schema_migrations'));
    const commitIdx = events.findIndex((e) => e.kind === 'commit');
    const unlockIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('pg_advisory_unlock'));
    assert.ok(lockIdx >= 0 && appliedIdx > lockIdx && unlockIdx > commitIdx);
    assert.equal(events[lockIdx].values[0], MIGRATION_ADVISORY_LOCK_ID);
    assert.equal(events[unlockIdx].values[0], MIGRATION_ADVISORY_LOCK_ID);

    events.length = 0;
    await assert.rejects(
      () => runMigrations({ migrationsDir: tmpDir, sqlClient: makeSpySql({ failApply: true }) }),
      /simulated tx DDL failure/
    );
    assert.ok(events.some((e) => e.kind === 'query' && e.q.includes('pg_advisory_unlock')));
    assert.equal(injectedEndCalls, 0);

    let ownedEndCalls = 0;
    const ownedFactory = () => {
      const c = makeSpySql();
      c.end = async () => { ownedEndCalls++; };
      return c;
    };
    await runMigrations({ dbUrl: 'postgresql://u:p@127.0.0.1:5432/db', migrationsDir: tmpDir, dryRun: true, createClientFn: ownedFactory });
    await listMigrations({ dbUrl: 'postgresql://u:p@127.0.0.1:5432/db', migrationsDir: tmpDir, createClientFn: ownedFactory });
    assert.equal(ownedEndCalls, 2);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export async function runMigrationReservedSessionTests() {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w6-reserve-'));
  try {
    await writeFile(path.join(tmpDir, '027AB_reserved_tx.sql'), 'ALTER TABLE public.demo ADD COLUMN x INT;\n', 'utf8');
    const discovered = getMigrationFiles(tmpDir);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].version, '027ab');

    const makeReservedPoolMock = ({ failDdl = false } = {}) => {
      const log = [];
      const pool = async (strings) => { throw new Error(`Outer pool must NOT execute SQL: ${buildQueryText(strings)}`); };
      pool.unsafe = async () => { throw new Error('Outer pool.unsafe must NOT run'); };
      pool.begin = async () => { throw new Error('Outer pool.begin must NOT run'); };
      pool.end = async () => { throw new Error('Injected pool.end must NOT run'); };
      pool.reserve = async () => {
        log.push({ kind: 'reserve' });
        const conn = async (strings, ...values) => {
          log.push({ kind: 'conn_query', q: buildQueryText(strings), values });
          return [];
        };
        conn.unsafe = async (stmt) => {
          log.push({ kind: 'conn_unsafe', stmt });
          if (failDdl && stmt.includes('ALTER TABLE')) throw new Error('ECONNRESET mid-tx DDL failure');
          return [];
        };
        conn.release = () => { log.push({ kind: 'release' }); };
        return conn;
      };
      return { pool, log };
    };

    const classify = (log) => log.map((e) => {
      if (e.kind === 'reserve' || e.kind === 'release') return e.kind;
      if (e.kind === 'conn_unsafe') return (e.stmt === 'BEGIN' || e.stmt === 'COMMIT' || e.stmt === 'ROLLBACK') ? e.stmt : 'DDL';
      if (e.q.includes('pg_advisory_lock')) return 'LOCK';
      if (e.q.includes('pg_advisory_unlock')) return 'UNLOCK';
      if (e.q.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) return 'ENSURE_SM';
      if (e.q.includes('FROM schema_migrations')) return 'SELECT_SM';
      if (e.q.includes('INSERT INTO schema_migrations')) return 'INSERT_SM';
      return e.q;
    });

    const okMock = makeReservedPoolMock({ failDdl: false });
    assert.equal((await runMigrations({ migrationsDir: tmpDir, sqlClient: okMock.pool })).applied, 1);
    assert.deepEqual(classify(okMock.log), ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'BEGIN', 'DDL', 'INSERT_SM', 'COMMIT', 'UNLOCK', 'release']);

    const failMock = makeReservedPoolMock({ failDdl: true });
    await assert.rejects(() => runMigrations({ migrationsDir: tmpDir, sqlClient: failMock.pool }), /ECONNRESET mid-tx DDL failure/);
    assert.deepEqual(classify(failMock.log), ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'BEGIN', 'DDL', 'ROLLBACK', 'UNLOCK', 'release']);

    // Non-transactional CONCURRENTLY mid-file failure must NEVER replay statement #1
    const concFile = path.join(tmpDir, '027b_conc_retry_test.sql');
    await writeFile(concFile, 'DROP INDEX CONCURRENTLY IF EXISTS public.idx_a;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_b ON public.t (col);\n', 'utf8');
    const executed = [];
    const concSql = async (strings) => { executed.push(buildQueryText(strings)); return []; };
    concSql.unsafe = async (stmt) => {
      executed.push(stmt);
      if (stmt.includes('CREATE INDEX CONCURRENTLY')) throw new Error('connection reset ECONNRESET timeout');
      return [];
    };
    concSql.begin = async () => { throw new Error('CONCURRENTLY migration must never enter sql.begin()'); };
    await assert.rejects(
      () => applyMigration(concSql, { version: '027b', name: 'conc_retry_test', filename: '027b_conc_retry_test.sql', filepath: concFile, numericPrefix: 27 }, { maxRetries: 3 }),
      /ECONNRESET/
    );
    assert.equal(executed.filter((s) => s.includes('DROP INDEX CONCURRENTLY')).length, 1);
    assert.equal(executed.filter((s) => s.includes('CREATE INDEX CONCURRENTLY')).length, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export async function runMigrationCliAndBaselineTests() {
  const parsedCli = parseCliArgs(
    [
      '--url=postgresql://pae:p=ss@db.example.internal:5432/pin_arbitrage?sslmode=require&application_name=pae-migrate',
      '--up-to=001',
      '--file=001_clean_schema.sql',
      '--dry-run',
      '--allow-offline'
    ],
    { DATABASE_URL: 'postgresql://fallback/db' }
  );
  assert.equal(parsedCli.dbUrl, 'postgresql://pae:p=ss@db.example.internal:5432/pin_arbitrage?sslmode=require&application_name=pae-migrate');
  assert.equal(parsedCli.upToVersion, '001');
  assert.equal(parsedCli.singleFile, '001_clean_schema.sql');
  assert.equal(parsedCli.dryRun, true);
  assert.equal(parsedCli.allowOffline, true);

  assert.equal(splitSqlStatements('SELECT 1; DO $$ BEGIN PERFORM 1; END $$;').length, 2);
  assert.equal(calculateChecksum('SELECT 1;').length, 64);

  assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, 'SELECT 1;\r\n'), /CRLF/);
  assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, 'BEGIN;\nSELECT 1;\nCOMMIT;\n'), /BEGIN\/COMMIT/);
  assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, "DELETE FROM public.schema_migrations WHERE version = '001';\n"), /DELETE FROM schema_migrations/i);
  assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, 'CREATE INDEX CONCURRENTLY idx_x ON t(c);\nUPDATE t SET c = 1;\n'), /CONCURRENTLY/);

  // Validate real on-disk V6 migrations dynamically against CANONICAL_V6_MIGRATIONS
  const files = getMigrationFiles();
  assert.equal(files.length, CANONICAL_V6_MIGRATIONS.length, `Expected strictly ${CANONICAL_V6_MIGRATIONS.length} canonical V6 migration files in scripts/migrations/`);
  const [baseline, mig002, mig003, mig004, mig005, mig006, mig007] = files;
  assert.deepEqual(
    files.map((f) => [f.version, f.name]),
    CANONICAL_V6_MIGRATIONS.map((m) => [m.version, m.name])
  );

  const rawBytes007 = await loadMigrationBytes('007_v6_schema_hardening_and_sargability.sql');
  assert.equal(rawBytes007.filter((b) => b === 13).length, 0, '007 migration must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes007[0] === 0xef && rawBytes007[1] === 0xbb && rawBytes007[2] === 0xbf, false, '007 migration must have 0 UTF-8 BOM');
  const text007 = rawBytes007.toString('utf8');
  for (const needle of ['chk_ump_no_self_root', 'chk_ws_settings_top_n', 'idx_kspp_ws_sig', 'idx_ump_image_signature']) {
    assert.ok(text007.includes(needle), `007 must include ${needle}`);
  }
  const val007 = validateMigrationContent(mig007, text007);
  assert.equal(val007.valid, true);
  assert.equal(val007.hasConcurrently, false);

  const rawBytes006 = await loadMigrationBytes('006_v6_campaign_kernels_and_serp_history.sql');
  assert.equal(rawBytes006.filter((b) => b === 13).length, 0, '006 migration must be strictly LF-only (0 CR bytes)');
  const text006 = rawBytes006.toString('utf8');
  for (const needle of [
    'keyword_serp_daily_history',
    'keyword_popular_pins_history',
    'campaign_dismissed_pins',
    'pin_status',
    'profile_status',
    'best_auth_rank',
    'DROP TABLE IF EXISTS public.pin_visual_search_cache CASCADE'
  ]) {
    assert.ok(text006.includes(needle), `006 must include ${needle}`);
  }
  const val006 = validateMigrationContent(mig006, text006);
  assert.equal(val006.valid, true);
  assert.equal(val006.hasConcurrently, false);

  const rawBytes005 = await loadMigrationBytes('005_v6_phase3_scale_and_rate_guard.sql');
  assert.equal(rawBytes005.filter((b) => b === 13).length, 0, '005 migration must be strictly LF-only (0 CR bytes)');
  const text005 = rawBytes005.toString('utf8');
  for (const needle of ['auth_lease_owner', 'auth_cooldown_until', 'auth_daily_requests', 'auth_last_seen_at', 'idx_tk_lower_keyword_trgm', 'idx_ump_search_trgm']) {
    assert.ok(text005.includes(needle), `005 must include ${needle}`);
  }
  const sqlStmts005 = splitSqlStatements(text005.replace(/^\s*--.*$/gm, '')).join('\n');
  assert.equal(/\bpinterest_cookie_enc\b|\bcookie_health\b|\bDROP\s+INDEX\b|\bCONCURRENTLY\b|\bCREATE\s+(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\b/i.test(sqlStmts005), false, '005 SQL must never touch cookies, DROP INDEX, CONCURRENTLY, or create tables/views');
  const val005 = validateMigrationContent(mig005, text005);
  assert.equal(val005.valid, true);
  assert.equal(val005.hasConcurrently, false);

  const rawBytes004 = await loadMigrationBytes('004_v6_watchlist_boards_and_studio_hygiene.sql');
  assert.equal(rawBytes004.filter((b) => b === 13).length, 0, '004 migration must be strictly LF-only (0 CR bytes)');
  const text004 = rawBytes004.toString('utf8');
  assert.ok(text004.includes('watchlist_pins_auto_related_enabled'), '004 must add watchlist_pins_auto_related_enabled');
  assert.ok(text004.includes('chk_cp_valid_creator_handle'), '004 must add chk_cp_valid_creator_handle');
  assert.ok(text004.includes('chk_ww_valid_creator_handle'), '004 must add chk_ww_valid_creator_handle');
  assert.ok(text004.includes('idx_ww_pin_related_due'), '004 must add idx_ww_pin_related_due');
  assert.ok(text004.includes('idx_wnp_ws_source_kw_seen'), '004 must add idx_wnp_ws_source_kw_seen');
  assert.ok(text004.includes('idx_wnp_ws_seed_query_lower_seen'), '004 must add idx_wnp_ws_seed_query_lower_seen');
  const sqlStmts004 = splitSqlStatements(text004.replace(/^\s*--.*$/gm, '')).join('\n');
  assert.equal(/\bpinterest_cookie_enc\b|\bcookie_health\b|\bDROP\s+INDEX\b|\bCONCURRENTLY\b/i.test(sqlStmts004), false, '004 SQL statements must never touch cookie columns, DROP INDEX, or CONCURRENTLY');
  const val004 = validateMigrationContent(mig004, text004);
  assert.equal(val004.valid, true);
  assert.equal(val004.hasConcurrently, false);

  const rawBytes003 = await loadMigrationBytes('003_related_engine_and_guest_discovery.sql');
  assert.equal(rawBytes003.filter((b) => b === 13).length, 0, '003 migration must be strictly LF-only (0 CR bytes)');
  const text003 = rawBytes003.toString('utf8');
  assert.ok(text003.includes('guest_only_discovery'), '003 must add guest_only_discovery');
  assert.ok(text003.includes('"engine_mode":"seo_pure"'), '003 must set default pin_graph_rules.engine_mode to seo_pure');
  const sqlStmts003 = splitSqlStatements(text003.replace(/^\s*--.*$/gm, '')).join('\n');
  assert.equal(/\bpinterest_cookie_enc\b|\bcookie_health\b/i.test(sqlStmts003), false, '003 SQL statements must never touch pinterest_cookie_enc or cookie_health');
  assert.equal(validateMigrationContent(mig003, text003).valid, true);

  const rawBytes002 = await loadMigrationBytes('002_workspace_settings_watchlist_and_defaults.sql');
  assert.equal(rawBytes002.filter((b) => b === 13).length, 0, '002 migration must be strictly LF-only (0 CR bytes)');
  const text002 = rawBytes002.toString('utf8');
  assert.ok(text002.includes('watchlist_daily_metrics_enabled'), '002 must add watchlist_daily_metrics_enabled');
  assert.ok(text002.includes('watchlist_full_sweep_enabled'), '002 must add watchlist_full_sweep_enabled');
  assert.ok(text002.includes('SET DEFAULT 1500'), '002 must raise default min_repin_count to 1500');
  assert.ok(text002.includes('"min_repins":1500'), '002 must raise default pin_graph_rules.min_repins to 1500');
  const sqlStmts002 = splitSqlStatements(text002.replace(/^\s*--.*$/gm, '')).join('\n');
  assert.equal(/\bpinterest_cookie_enc\b|\bcookie_health\b/i.test(sqlStmts002), false, '002 SQL statements must never touch pinterest_cookie_enc or cookie_health');
  assert.equal(validateMigrationContent(mig002, text002).valid, true);

  const rawBytes = await loadMigrationBytes('001_clean_schema.sql');
  const crCount = rawBytes.filter((b) => b === 13).length;
  assert.equal(crCount, 0, '001_clean_schema.sql must be strictly LF-only (0 CR bytes)');
  const text = rawBytes.toString('utf8');
  assert.ok(text.includes('chk_ws_settings_cookie_enc_v1'), '001_clean_schema.sql must enforce enc:v1 cookie constraint');
  assert.ok(text.includes('workspace_newborn_pins'), '001_clean_schema.sql must define workspace_newborn_pins');
  assert.ok(text.includes('workspace_creator_tracked_pins'), '001_clean_schema.sql must define workspace_creator_tracked_pins');
  assert.ok(text.includes('keyword_expansions'), '001_clean_schema.sql must define keyword_expansions');
  assert.ok(text.includes('trends_cache'), '001_clean_schema.sql must define trends_cache');
  assert.ok(text.includes('watchlist_sweep_interval_days'), '001_clean_schema.sql must define watchlist_sweep_interval_days');
  assert.ok(text.includes('idx_ww_creator_sweep_due'), '001_clean_schema.sql must define idx_ww_creator_sweep_due');
  assert.ok(text.includes('idx_ump_visual_annotations_tags_gin'), '001_clean_schema.sql must define idx_ump_visual_annotations_tags_gin');
  assert.equal(text.includes('age_days NUMERIC DEFAULT 180'), false, 'candidate_graph_nodes.age_days must not default to 180');
  assert.ok(text.includes('age_days NUMERIC,'), '001_clean_schema.sql must define nullable candidate_graph_nodes.age_days');
  assert.ok(text.includes('chk_ww_entity_key_norm'), '001_clean_schema.sql must enforce normalized workspace_watchlist.entity_key');
  assert.ok(text.includes('idx_ww_entity_lookup'), '001_clean_schema.sql must define idx_ww_entity_lookup');
  for (const retiredObj of [
    'pa_topic_clusters_page',
    'app_settings',
    'newborn_candidates',
    'newborn_rookie_accounts',
    'keyword_guided_capsules',
    'seed_guided_search_capsules'
  ]) {
    assert.equal(text.includes(retiredObj), false, `001_clean_schema.sql must contain zero references to retired object '${retiredObj}'`);
  }

  // 001_clean_schema.sql --force guard: zero unconditional DROP CONSTRAINT / DROP INDEX
  assert.equal(/\bDROP\s+CONSTRAINT\s+IF\s+EXISTS\b/i.test(text), false, '001_clean_schema.sql must guard constraints with IF NOT EXISTS instead of unconditional DROP CONSTRAINT');
  assert.equal(/\bDROP\s+INDEX\s+IF\s+EXISTS\b/i.test(text), false, '001_clean_schema.sql must use CREATE INDEX IF NOT EXISTS without unconditional DROP INDEX');

  const valRes = validateMigrationContent(baseline, text);
  assert.equal(valRes.valid, true);
  assert.equal(valRes.skippedStrict, false, '001_clean_schema.sql must undergo strict >= 001 validation');

  // 001_clean_schema.sql runs transactionally in applyMigration mock including atomic V4 clean-slate purge DO $$ block
  const txStmts = [];
  let enteredTx = false;
  const mockTxSql = Object.assign(async () => [], {
    unsafe: async () => { throw new Error('001_clean_schema.sql must run inside tx'); },
    begin: async (cb) => {
      enteredTx = true;
      const tx = Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } });
      await cb(tx);
    }
  });
  assert.equal((await applyMigration(mockTxSql, baseline)).success, true);
  assert.equal(enteredTx, true);
  assert.ok(txStmts.length > 0, '001_clean_schema.sql must execute DDL statements inside tx');
  const purgeStmt = txStmts[0] || '';
  assert.match(purgeStmt, /pg_matviews/i, 'Atomic clean-slate purge must inspect pg_matviews');
  assert.match(purgeStmt, /pg_views/i, 'Atomic clean-slate purge must inspect pg_views');
  assert.match(purgeStmt, /pg_tables/i, 'Atomic clean-slate purge must inspect pg_tables');
  assert.match(purgeStmt, /pg_proc/i, 'Atomic clean-slate purge must inspect pg_proc');
  assert.match(purgeStmt, /deptype\s*=\s*'e'/i, 'Atomic clean-slate purge must exclude extension-owned objects');
  assert.match(purgeStmt, /DROP MATERIALIZED VIEW IF EXISTS/i, 'Atomic clean-slate purge must drop legacy materialized views');
  assert.match(purgeStmt, /DROP VIEW IF EXISTS/i, 'Atomic clean-slate purge must drop legacy views');
  assert.match(purgeStmt, /DROP TABLE IF EXISTS/i, 'Atomic clean-slate purge must drop legacy tables');
  assert.match(purgeStmt, /DROP FUNCTION IF EXISTS/i, 'Atomic clean-slate purge must drop legacy functions');

  // Case 1A (Already on V6: 001/clean_schema + 002/workspace_settings_watchlist_and_defaults) -> fast 0ms idempotent skip
  const makeCaseSql = (appliedRows) => {
    const ddlExecuted = [];
    const insertedRows = [];
    const c = async (strings, ...values) => {
      const q = buildQueryText(strings);
      if (q.includes('FROM schema_migrations')) return appliedRows;
      if (q.includes('INSERT INTO schema_migrations')) insertedRows.push(values);
      return [];
    };
    c.unsafe = async (s) => { ddlExecuted.push(s); return []; };
    c.begin = async (cb) => {
      const tx = async (strings, ...values) => {
        const q = buildQueryText(strings);
        if (q.includes('INSERT INTO schema_migrations')) insertedRows.push(values);
        return [];
      };
      tx.unsafe = async (s) => { ddlExecuted.push(s); return []; };
      await cb(tx);
    };
    return { c, ddlExecuted, insertedRows };
  };

  const case1a = makeCaseSql(files.map((f) => ({ version: f.version, name: f.name, checksum: f.checksum })));
  const case1aRes = await runMigrations({ sqlClient: case1a.c });
  assert.equal(case1aRes.applied, 0, 'Case 1A (V6 fully applied) must apply 0');
  assert.equal(case1aRes.skipped, CANONICAL_V6_MIGRATIONS.length, 'Case 1A (V6 fully applied) must skip all canonical V6 migrations');
  assert.equal(case1a.ddlExecuted.length, 0, 'Case 1A (V6 fully applied) must execute 0 DDL');

  // Case 1B (Live production DB on 001..004) -> skips 001..004, applies remaining canonical migrations with zero destructive table wipes
  const case1b = makeCaseSql([
    { version: '001', name: 'clean_schema', checksum: baseline.checksum },
    { version: '002', name: 'workspace_settings_watchlist_and_defaults', checksum: mig002.checksum },
    { version: '003', name: 'related_engine_and_guest_discovery', checksum: mig003.checksum },
    { version: '004', name: 'v6_watchlist_boards_and_studio_hygiene', checksum: mig004.checksum }
  ]);
  const case1bExpectedApplied = CANONICAL_V6_MIGRATIONS.length - 4;
  const case1bRes = await runMigrations({ sqlClient: case1b.c });
  assert.equal(case1bRes.applied, case1bExpectedApplied, 'Case 1B (live 001..004 DB) must apply ONLY post-004 migrations');
  assert.equal(case1bRes.skipped, 4, 'Case 1B (live 001..004 DB) must skip 001..004');
  assert.equal(case1b.insertedRows.length, case1bExpectedApplied);
  assert.deepEqual(case1b.insertedRows.map((r) => [r[0], r[1]]), CANONICAL_V6_MIGRATIONS.slice(4).map((m) => [m.version, m.name]));
  const unexpectedDropTable = case1b.ddlExecuted.some((s) => {
    const stripped = String(s || '').replace(/^\s*--.*$/gm, '').trim();
    return /DROP\s+TABLE/i.test(stripped) && !/^DROP\s+TABLE\s+IF\s+EXISTS\s+public\.pin_visual_search_cache\s+CASCADE\s*;?$/i.test(stripped);
  });
  assert.equal(unexpectedDropTable, false, 'Case 1B must NEVER run destructive V4 DROP TABLE (only 006 pin_visual_search_cache retirement permitted)');
  assert.equal(case1b.ddlExecuted.some((s) => s.includes('idx_ump_search_trgm')), true);
  assert.equal(case1b.ddlExecuted.some((s) => s.includes('keyword_serp_daily_history')), true);
  assert.equal(case1b.ddlExecuted.some((s) => s.includes('chk_ump_no_self_root')), true);

  // Case 2 (Legacy V4 detected: 001/baseline_schema + 029) -> triggers atomic V4 purge + rebuild (001..latest)
  const expectedAll = CANONICAL_V6_MIGRATIONS.map((m) => [m.version, m.name]);
  const case2 = makeCaseSql([
    { version: '001', name: 'baseline_schema', checksum: 'legacy001' },
    { version: '029', name: 'legacy_v4_final', checksum: 'legacy029' }
  ]);
  const case2Res = await runMigrations({ sqlClient: case2.c });
  assert.equal(case2Res.applied, CANONICAL_V6_MIGRATIONS.length, 'Case 2 (legacy V4) must NOT skip and must apply all canonical V6 migrations');
  assert.equal(case2Res.skipped, 0);
  assert.match(case2.ddlExecuted[0] || '', /DROP TABLE IF EXISTS/i, 'Case 2 must run atomic V4 purge first');
  assert.deepEqual(case2.insertedRows.map((r) => [r[0], r[1]]), expectedAll);

  // Case 3 (Brand-new empty DB) -> executes all canonical V6 migrations cleanly
  const case3 = makeCaseSql([]);
  const latestVersion = CANONICAL_V6_MIGRATIONS[CANONICAL_V6_MIGRATIONS.length - 1].version;
  const case3Res = await runMigrations({ sqlClient: case3.c, upToVersion: latestVersion });
  assert.equal(case3Res.applied, CANONICAL_V6_MIGRATIONS.length, 'Case 3 (empty DB) must apply all canonical V6 migrations');
  assert.deepEqual(case3.insertedRows.map((r) => [r[0], r[1]]), expectedAll);

  // Test non-transactional CONCURRENTLY execution via a temp synthetic .sql file in tmpDir
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-conc-nontx-'));
  try {
    const concFilename = '002_concurrent_indexes.sql';
    const concPath = path.join(tmpDir, concFilename);
    const concSqlText = [
      'DROP INDEX CONCURRENTLY IF EXISTS public.idx_synthetic_old;',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_synthetic_new ON public.workspaces (slug);',
      ''
    ].join('\n');
    await writeFile(concPath, concSqlText, 'utf8');

    const concMig = {
      version: '002',
      name: 'concurrent_indexes',
      filename: concFilename,
      filepath: concPath,
      numericPrefix: 2
    };
    const concVal = validateMigrationContent(concMig, concSqlText);
    assert.equal(concVal.valid, true);
    assert.equal(concVal.skippedStrict, false);

    const nonTxStmts = [];
    let enteredNonTx = false;
    const mockNonTx = Object.assign(async () => [], {
      unsafe: async (s) => { nonTxStmts.push(s); return []; },
      begin: async () => { enteredNonTx = true; }
    });
    assert.equal((await applyMigration(mockNonTx, concMig)).success, true);
    assert.equal(enteredNonTx, false);
    assert.equal(nonTxStmts.length, 2);
    for (const stmt of nonTxStmts) {
      assert.match(stmt, /\bCONCURRENTLY\s+IF\s+(?:NOT\s+)?EXISTS\b/i);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}
