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
      if (e.q.includes('SET jit = off')) return 'JIT_OFF';
      if (e.q.includes('current_database()')) return 'CURRENT_DB';
      if (e.q.includes('INSERT INTO schema_migrations')) return 'INSERT_SM';
      return e.q;
    });

    const okMock = makeReservedPoolMock({ failDdl: false });
    assert.equal((await runMigrations({ migrationsDir: tmpDir, sqlClient: okMock.pool })).applied, 1);
    assert.deepEqual(classify(okMock.log), ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'JIT_OFF', 'CURRENT_DB', 'BEGIN', 'DDL', 'INSERT_SM', 'COMMIT', 'UNLOCK', 'release']);

    const failMock = makeReservedPoolMock({ failDdl: true });
    await assert.rejects(() => runMigrations({ migrationsDir: tmpDir, sqlClient: failMock.pool }), /ECONNRESET mid-tx DDL failure/);
    assert.deepEqual(classify(failMock.log), ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'JIT_OFF', 'CURRENT_DB', 'BEGIN', 'DDL', 'ROLLBACK', 'UNLOCK', 'release']);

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

  // Validate real on-disk V6 migrations dynamically against CANONICAL_V6_MIGRATIONS (001..011)
  const files = getMigrationFiles();
  assert.equal(files.length, 11, 'PAE V6 Rev 7.0+ must ship strictly 11 canonical migration files (001..011)');
  assert.equal(files.length, CANONICAL_V6_MIGRATIONS.length, `Expected strictly ${CANONICAL_V6_MIGRATIONS.length} canonical V6 migration files in scripts/migrations/`);
  const [baseline, mig002, mig003, mig004, mig005, mig006, mig007, mig008, mig009, mig010, mig011] = files;
  assert.deepEqual(
    files.map((f) => [f.version, f.name]),
    CANONICAL_V6_MIGRATIONS.map((m) => [m.version, m.name])
  );
  const rawBytes002 = await loadMigrationBytes(mig002.filename);
  assert.equal(rawBytes002.filter((b) => b === 13).length, 0, '002_cookie_pool_and_work_items.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes002[0] === 0xef && rawBytes002[1] === 0xbb && rawBytes002[2] === 0xbf, false, '002 must have 0 UTF-8 BOM');
  const text002 = rawBytes002.toString('utf8');
  assert.ok(text002.includes('workspace_cookie_pool') && text002.includes('newborn_run_work_items'), '002 must define workspace_cookie_pool & newborn_run_work_items');

  const rawBytes003 = await loadMigrationBytes(mig003.filename);
  assert.equal(rawBytes003.filter((b) => b === 13).length, 0, '003_hub_stats_retention_and_storage_hygiene.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes003[0] === 0xef && rawBytes003[1] === 0xbb && rawBytes003[2] === 0xbf, false, '003 must have 0 UTF-8 BOM');
  const text003 = rawBytes003.toString('utf8');
  for (const tok of ['folder_summary_stats', 'newborn_max_daily_campaigns', 'retention_enabled', 'retention_days', 'idx_ksdh_recorded_date_brin', 'idx_kpph_recorded_date_brin', 'idx_kfi_ws_folder_kw']) {
    assert.ok(text003.includes(tok), `003 must define ${tok}`);
  }

  const rawBytes004 = await loadMigrationBytes(mig004.filename);
  assert.equal(rawBytes004.filter((b) => b === 13).length, 0, '004_settings_ssot_and_autovacuum.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes004[0] === 0xef && rawBytes004[1] === 0xbb && rawBytes004[2] === 0xbf, false, '004 must have 0 UTF-8 BOM');
  const text004 = rawBytes004.toString('utf8');
  for (const tok of ['DROP COLUMN IF EXISTS execution_mode', 'DROP COLUMN IF EXISTS last_discovery_run_at', 'DROP COLUMN IF EXISTS last_watchlist_poll_at', 'autovacuum_vacuum_scale_factor = 0.02', 'autovacuum_analyze_scale_factor = 0.01']) {
    assert.ok(text004.includes(tok), `004 must define ${tok}`);
  }

  const rawBytes005 = await loadMigrationBytes(mig005.filename);
  assert.equal(rawBytes005.filter((b) => b === 13).length, 0, '005_pg16_scaling_indexes_and_btree_hygiene.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes005[0] === 0xef && rawBytes005[1] === 0xbb && rawBytes005[2] === 0xbf, false, '005 must have 0 UTF-8 BOM');
  const text005 = rawBytes005.toString('utf8');
  for (const tok of ['idx_cp_verified_website_domain', 'idx_kip_ws_pin', 'idx_kspp_pin_ws', 'idx_kpph_recorded_date_keyset', 'idx_wnp_ws_last_run', 'idx_tk_interest_slug', 'idx_ke_interest_slug', 'idx_nrwi_workspace_id']) {
    assert.ok(text005.includes(tok), `005 must define ${tok}`);
  }

  const rawBytes006 = await loadMigrationBytes(mig006.filename);
  assert.equal(rawBytes006.filter((b) => b === 13).length, 0, '006_domain_backoff_and_status_ssot.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes006[0] === 0xef && rawBytes006[1] === 0xbb && rawBytes006[2] === 0xbf, false, '006 must have 0 UTF-8 BOM');
  const text006 = rawBytes006.toString('utf8');
  for (const tok of ['whois_fail_count', 'ads_fail_count', 'whois_retry_after', 'ads_retry_after', 'chk_df_whois_fail_count_nonneg', 'chk_df_ads_fail_count_nonneg', 'DROP COLUMN IF EXISTS age_status']) {
    assert.ok(text006.includes(tok), `006 must define ${tok}`);
  }

  const rawBytes007 = await loadMigrationBytes(mig007.filename);
  assert.equal(rawBytes007.filter((b) => b === 13).length, 0, '007_system_settings.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes007[0] === 0xef && rawBytes007[1] === 0xbb && rawBytes007[2] === 0xbf, false, '007 must have 0 UTF-8 BOM');
  const text007 = rawBytes007.toString('utf8');
  for (const tok of ['CREATE TABLE IF NOT EXISTS public.system_settings', 'overnight_stages', 'chk_system_settings_overnight_stages_obj', 'fillfactor = 80', 'INSERT INTO public.system_settings']) {
    assert.ok(text007.includes(tok), `007 must define ${tok}`);
  }
  assert.equal(text007.includes('idx_dir_ws_visibility_saves'), false, '007 must NOT create idx_dir_ws_visibility_saves');

  const rawBytes008 = await loadMigrationBytes(mig008.filename);
  assert.equal(rawBytes008.filter((b) => b === 13).length, 0, '008_creator_deltas_3d.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes008[0] === 0xef && rawBytes008[1] === 0xbb && rawBytes008[2] === 0xbf, false, '008 must have 0 UTF-8 BOM');
  const text008 = rawBytes008.toString('utf8');
  for (const tok of ['ALTER TABLE public.competitor_profiles', 'ADD COLUMN IF NOT EXISTS delta_reach_3d BIGINT DEFAULT 0', 'ADD COLUMN IF NOT EXISTS delta_views_3d BIGINT DEFAULT 0']) {
    assert.ok(text008.includes(tok), `008 must define ${tok}`);
  }

  const rawBytes009 = await loadMigrationBytes(mig009.filename);
  assert.equal(rawBytes009.filter((b) => b === 13).length, 0, '009_purge_ghost_metadata_and_dead_gains.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes009[0] === 0xef && rawBytes009[1] === 0xbb && rawBytes009[2] === 0xbf, false, '009 must have 0 UTF-8 BOM');
  const text009 = rawBytes009.toString('utf8');
  for (const tok of ['UPDATE public.keyword_folders', 'ALTER TABLE public.universal_master_pins', 'DROP COLUMN IF EXISTS gains_5d', 'DROP COLUMN IF EXISTS gains_10d', 'DROP COLUMN IF EXISTS gains_15d']) {
    assert.ok(text009.includes(tok), `009 must define ${tok}`);
  }
  assert.equal(text009.includes('DROP COLUMN IF EXISTS gains_7d'), false, '009 must preserve gains_7d');

  const rawBytes010 = await loadMigrationBytes(mig010.filename);
  assert.equal(rawBytes010.filter((b) => b === 13).length, 0, '010_workspace_dismissed_creators.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes010[0] === 0xef && rawBytes010[1] === 0xbb && rawBytes010[2] === 0xbf, false, '010 must have 0 UTF-8 BOM');
  const text010 = rawBytes010.toString('utf8');
  for (const tok of ['CREATE TABLE IF NOT EXISTS public.workspace_dismissed_creators', 'UNIQUE NULLS NOT DISTINCT (workspace_id, folder_id, username)', 'fk_wdc_folder_workspace', 'chk_wdc_username_canon', 'idx_wdc_username_workspace']) {
    assert.ok(text010.includes(tok), `010 must define ${tok}`);
  }

  const rawBytes011 = await loadMigrationBytes(mig011.filename);
  assert.equal(rawBytes011.filter((b) => b === 13).length, 0, '011 must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes011[0] === 0xef && rawBytes011[1] === 0xbb && rawBytes011[2] === 0xbf, false, '011 must have 0 UTF-8 BOM');
  const text011 = rawBytes011.toString('utf8');
  for (const tok of ['missed_auth_days', 'missed_guest_days', 'chk_ksp_active_has_slot', "'grace'", 'capture_promoted_ads']) {
    assert.ok(text011.includes(tok), `011 must define ${tok}`);
  }

  const rawBytes = await loadMigrationBytes('001_clean_schema.sql');
  const crCount = rawBytes.filter((b) => b === 13).length;
  assert.equal(crCount, 0, '001_clean_schema.sql must be strictly LF-only (0 CR bytes)');
  assert.equal(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf, false, '001_clean_schema.sql must have 0 UTF-8 BOM');
  const text = rawBytes.toString('utf8');
  assert.ok(text.includes('chk_ws_settings_cookie_enc_v1'), '001_clean_schema.sql must enforce enc:v1 cookie constraint');
  assert.ok(text.includes('workspace_newborn_pins'), '001_clean_schema.sql must define workspace_newborn_pins');
  assert.ok(text.includes('workspace_creator_tracked_pins'), '001_clean_schema.sql must define workspace_creator_tracked_pins');
  assert.ok(text.includes('keyword_expansions'), '001_clean_schema.sql must define keyword_expansions');
  assert.ok(text.includes('trends_cache'), '001_clean_schema.sql must define trends_cache');
  assert.ok(text.includes('pinterest_interest_taxonomy'), '001_clean_schema.sql must define pinterest_interest_taxonomy');
  assert.ok(text.includes('workspace_linkless_rollup'), '001_clean_schema.sql must define workspace_linkless_rollup');
  assert.ok(text.includes('watchlist_sweep_interval_days'), '001_clean_schema.sql must define watchlist_sweep_interval_days');
  assert.ok(text.includes('watchlist_daily_metrics_enabled'), '001_clean_schema.sql must define watchlist_daily_metrics_enabled');
  assert.ok(text.includes('watchlist_pins_auto_related_enabled'), '001_clean_schema.sql must define watchlist_pins_auto_related_enabled');
  assert.ok(text.includes('guest_only_discovery'), '001_clean_schema.sql must define guest_only_discovery');
  assert.equal(text.includes('auth_lease_owner'), false, '001_clean_schema.sql must NOT define retired auth_lease_owner');
  assert.ok(text.includes('newborn_cluster_keywords'), '001_clean_schema.sql must define newborn_cluster_keywords');
  assert.ok(text.includes('keyword_serp_daily_history'), '001_clean_schema.sql must define keyword_serp_daily_history');
  assert.ok(text.includes('keyword_popular_pins_history'), '001_clean_schema.sql must define keyword_popular_pins_history');
  assert.ok(text.includes('campaign_dismissed_pins'), '001_clean_schema.sql must define campaign_dismissed_pins');
  assert.ok(text.includes('idx_ww_entity_type_key'), '001_clean_schema.sql must define idx_ww_entity_type_key');
  assert.ok(text.includes('idx_cp_trgm_display_name'), '001_clean_schema.sql must define idx_cp_trgm_display_name');
  assert.ok(text.includes('idx_cp_verified_website_domain'), '001_clean_schema.sql must define idx_cp_verified_website_domain');
  assert.ok(text.includes('idx_wnp_ws_unfoldered'), '001_clean_schema.sql must define idx_wnp_ws_unfoldered');
  assert.ok(text.includes('idx_cb_board_id'), '001_clean_schema.sql must define idx_cb_board_id');
  assert.ok(text.includes('trg_ump_sync_clean_domain_ins') && text.includes('trg_ump_sync_clean_domain_upd'), '001_clean_schema.sql must define split clean_domain triggers');
  assert.equal(text.includes('newborn_cadence_override_days'), false, '001_clean_schema.sql must drop write-dead newborn_cadence_override_days');
  assert.ok(text.includes('idx_ump_visual_annotations_tags_gin'), '001_clean_schema.sql must define idx_ump_visual_annotations_tags_gin');
  assert.ok(text.includes('idx_ump_search_trgm'), '001_clean_schema.sql must define idx_ump_search_trgm');
  assert.ok(text.includes('idx_kspp_sig_unlinked'), '001_clean_schema.sql must define idx_kspp_sig_unlinked');
  assert.ok(text.includes('idx_kspp_ws_pin'), '001_clean_schema.sql must define idx_kspp_ws_pin');
  assert.ok(text.includes('chk_ump_no_self_root'), '001_clean_schema.sql must enforce chk_ump_no_self_root');
  assert.ok(text.includes('chk_cp_canon_username'), '001_clean_schema.sql must enforce chk_cp_canon_username');
  assert.ok(text.includes('chk_cp_valid_creator_handle'), '001_clean_schema.sql must enforce chk_cp_valid_creator_handle');
  assert.ok(text.includes('chk_cp_no_mirror_meta'), '001_clean_schema.sql must enforce chk_cp_no_mirror_meta');
  assert.ok(text.includes('last_pin_at TIMESTAMPTZ NULL'), '001_clean_schema.sql must define competitor_profiles.last_pin_at');
  assert.ok(text.includes('last_discovery_run_at TIMESTAMPTZ NULL'), '001_clean_schema.sql must define workspace_settings.last_discovery_run_at');
  assert.ok(text.includes('last_watchlist_poll_at TIMESTAMPTZ NULL'), '001_clean_schema.sql must define workspace_settings.last_watchlist_poll_at');
  assert.equal(text.includes('newborn_settings'), false, '001_clean_schema.sql must remove retired workspace_settings.newborn_settings');
  assert.ok(text.includes('"match_mode":"all"'), 'workspace_settings.pin_graph_rules SQL default must use match_mode=all');
  assert.equal(text.includes('"match_mode":"any"'), false, 'workspace_settings.pin_graph_rules SQL default must not use match_mode=any');
  assert.ok(text.includes('"related_pins":{"target_pins":300}'), 'workspace_settings.extraction_targets must omit retired related_pins.enabled');
  assert.ok(text.includes('"default_capsule_mode":"smart_compound"') && text.includes('"empty_annotation_retry_days":7'), 'workspace_settings.extraction_targets SQL default must include unified taxonomy/capsule defaults');
  assert.equal(text.includes('age_days NUMERIC DEFAULT 180'), false, 'candidate_graph_nodes.age_days must not default to 180');
  assert.ok(text.includes('age_days NUMERIC,'), '001_clean_schema.sql must define nullable candidate_graph_nodes.age_days');
  assert.ok(text.includes('chk_ww_entity_key_norm'), '001_clean_schema.sql must enforce normalized workspace_watchlist.entity_key');
  for (const droppedIdx of ['idx_kspp_ws_sig', 'idx_ww_entity_lookup', 'idx_ww_creator_sweep_due', 'idx_ww_pin_related_due', 'idx_ww_ws_active_type', 'idx_wctp_ws_comp_active']) {
    assert.equal(text.includes(droppedIdx), false, `001_clean_schema.sql must NOT retain dropped redundant index '${droppedIdx}'`);
  }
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

  // Case 1B (Custom multi-migration dir on 001..001+): skips already-applied 001 without destructive V4 purge, applies pending 002+
  const customDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w1-case1b-'));
  try {
    await writeFile(path.join(customDir, '001_clean_schema.sql'), 'CREATE TABLE IF NOT EXISTS public.demo_a (id INT PRIMARY KEY);\n', 'utf8');
    await writeFile(path.join(customDir, '002_additive_index.sql'), 'CREATE INDEX IF NOT EXISTS idx_demo_a_id ON public.demo_a (id);\n', 'utf8');
    const customFiles = getMigrationFiles(customDir);
    assert.equal(customFiles.length, 2);
    const case1b = makeCaseSql([{ version: '001', name: 'clean_schema', checksum: customFiles[0].checksum }]);
    const case1bRes = await runMigrations({ migrationsDir: customDir, sqlClient: case1b.c });
    assert.equal(case1bRes.applied, 1, 'Case 1B (001 already applied) must apply ONLY 002_additive_index');
    assert.equal(case1bRes.skipped, 1, 'Case 1B must skip 001_clean_schema');
    assert.deepEqual(case1b.insertedRows.map((r) => [r[0], r[1]]), [['002', 'additive_index']]);
    assert.equal(case1b.ddlExecuted.some((s) => /DROP\s+TABLE/i.test(s)), false, 'Case 1B must NEVER run destructive DROP TABLE');
    assert.equal(case1b.ddlExecuted.some((s) => s.includes('idx_demo_a_id')), true);
  } finally {
    await rm(customDir, { recursive: true, force: true });
  }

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
