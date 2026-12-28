/**
 * tests/249-pr08-mig014-replay-and-allowlist.test.mjs
 *
 * Offline Behavioral & DDL Contract Suite for PR-08 Migration 014, Historical
 * Replay Guards (003/004/010) & Superseded-Checksum Allowlist (`<= 490 NL`,
 * strictly LF-only, 0 BOM, 0 `node:fs` imports).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';

import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { inspectFileRetiredSymbolsForTest } from '../scripts/lib/dag-retired-symbols.mjs';
import { evaluateWorkspaceSettingsPayload, evaluatePgReadOnlyPayload } from '../scripts/lib/verify-live-evaluators.mjs';
import { evaluateRemotePgReadOnlyPayload } from '../scripts/instabox/deploy-preflight.mjs';
import {
  getMigrationFiles,
  splitSqlStatements,
  validateMigrationContent,
  applyMigration,
  runMigrations,
  SUPERSEDED_MIGRATION_CHECKSUMS as RUNNER_SUPERSEDED_CHECKSUMS,
  isSupersededMigrationChecksum as runnerIsSuperseded
} from '../scripts/migrate.mjs';
import {
  CANONICAL_V6_MIGRATIONS,
  SUPERSEDED_MIGRATION_CHECKSUMS,
  isSupersededMigrationChecksum
} from '../scripts/lib/migrate-cleanup.mjs';
import { verifyMigrationsDirectoryParity } from '../scripts/lib/dag-migration-parity.mjs';
import { EXPECTED_CANONICAL_MIGRATIONS, loadMigrationBytes, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const MIG003_FILE = '003_hub_stats_retention_and_storage_hygiene.sql';
const MIG004_FILE = '004_settings_ssot_and_autovacuum.sql';
const MIG010_FILE = '010_workspace_dismissed_creators.sql';
const MIG014_FILE = '014_schema_clean_slate_mirror.sql';

const EXPECTED_SUPERSEDED_DIGESTS = Object.freeze({
  '003': 'd00f44ccfc7f5ae41746fed1f7f96d9cd2654f8aeec5a78d68d6cb0eefe84cf1',
  '004': 'a72b0a94de49dea54985c178265f2594ab85380c83e0656078681a51f0f48d5d',
  '010': '508eee83ca94bb10c99f00d2803c8acb75ce0b8f47b777e0264ed68a0563d534',
  '012': '43ff5bd8e08d38f67821f77fe34fd13f70e05c0fb658a4db2acb94f2f1c147b7'
});

function countNewlines(buf) {
  let n = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
}

function buildQueryText(strings) {
  return Array.isArray(strings) ? strings.join('?').replace(/\s+/g, ' ').trim() : String(strings || '');
}

function makeRunnerSqlMock(appliedRows) {
  const ddlExecuted = [];
  const smInserts = [];
  const smUpdates = [];
  const allQueries = [];

  const recordSql = (q, values) => {
    allQueries.push({ q, values });
    if (/INSERT\s+INTO\s+(?:public\.)?schema_migrations\b/i.test(q)) smInserts.push(values);
    if (/UPDATE\s+(?:public\.)?schema_migrations\b/i.test(q)) smUpdates.push({ q, values });
  };

  const c = async (strings, ...values) => {
    const q = buildQueryText(strings);
    recordSql(q, values);
    if (q.includes('FROM schema_migrations')) return appliedRows;
    if (q.includes('AS is_v6')) return [{ is_v6: true }];
    return [];
  };
  c.unsafe = async (stmt) => {
    ddlExecuted.push(stmt);
    if (/UPDATE\s+(?:public\.)?schema_migrations\b/i.test(stmt)) smUpdates.push({ q: stmt, values: [] });
    return [];
  };
  c.begin = async (cb) => {
    const tx = async (strings, ...values) => {
      recordSql(buildQueryText(strings), values);
      return [];
    };
    tx.unsafe = async (stmt) => {
      ddlExecuted.push(stmt);
      if (/UPDATE\s+(?:public\.)?schema_migrations\b/i.test(stmt)) smUpdates.push({ q: stmt, values: [] });
      return [];
    };
    await cb(tx);
  };
  return { c, ddlExecuted, smInserts, smUpdates, allQueries };
}

describe('249.1 PR-08 Migration 014 DDL Hygiene, Parity & Double --force Replay', () => {
  it('enforces LF-only, 0 BOM, <= 418 NL, 14 canonical migrations, transactional hygiene & double tx replay', async () => {
    const raw = await loadMigrationBytes(MIG014_FILE);
    assert.equal(raw.filter((b) => b === 13).length, 0, '014 must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '014 must have 0 UTF-8 BOM');
    assert.ok(countNewlines(raw) <= 418, `014 must stay <= 418 NL (got ${countNewlines(raw)})`);

    const text = raw.toString('utf8');
    const files = getMigrationFiles();
    assert.equal(files.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.equal(CANONICAL_V6_MIGRATIONS.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS, EXPECTED_CANONICAL_MIGRATIONS);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '014'), {
      version: '014',
      name: 'schema_clean_slate_mirror'
    });

    const mig014 = files.find((f) => f.version === '014');
    assert.ok(mig014 && mig014.filename === MIG014_FILE);
    const val = validateMigrationContent(mig014, text);
    assert.deepEqual([val.valid, val.hasConcurrently, val.skippedStrict], [true, false, false]);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true, `Migration parity failed: ${parity.violations.join('; ')}`);
    assert.equal(parity.migrations.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.equal(parity.migrations.includes(MIG014_FILE), true);

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const body = stmts.join('\n');
    assert.equal(/\bCONCURRENTLY\b/i.test(body), false);
    assert.equal(/\bDELETE\s+FROM\s+(?:public\.)?"?schema_migrations"?\b/i.test(body), false);
    assert.equal(/\bCREATE\s+(?:TABLE|MATERIALIZED\s+VIEW|VIEW|TRIGGER|OR\s+REPLACE\s+FUNCTION|FUNCTION)\b/i.test(body), false);

    // Double transactional --force replay
    const txStmts = [];
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('014 must execute inside tx'); },
      begin: async (cb) => cb(Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } }))
    });
    assert.equal((await applyMigration(mockTxSql, mig014)).success, true);
    assert.equal((await applyMigration(mockTxSql, mig014)).success, true);
    assert.equal(txStmts.length, stmts.length * 2, '--force double replay must execute all 014 statements cleanly');
  });

  it('locks every 014 table/column drop, guarded backfill, ordering & tightened chk_nr_run_type contract', async () => {
    const text = (await loadMigrationBytes(MIG014_FILE)).toString('utf8');
    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const body = stmts.join('\n');

    // 1. Table drop (46 -> 45)
    assert.match(body, /DROP\s+TABLE\s+IF\s+EXISTS\s+public\.cluster_arbitrage_metrics\b/i);

    // 2. workspace_settings taxonomy promotion, idempotent constraint, guarded backfill, then 4 drops
    const addColsIdx = stmts.findIndex((s) => /ALTER\s+TABLE\s+public\.workspace_settings[\s\S]*ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+taxonomy_refresh_days\s+SMALLINT\s+NOT\s+NULL\s+DEFAULT\s+7[\s\S]*ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+taxonomy_scope_include_related\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+TRUE/i.test(s));
    const addChkIdx = stmts.findIndex((s) => /pg_constraint[\s\S]*chk_ws_taxonomy_refresh_days[\s\S]*CHECK\s*\(\s*taxonomy_refresh_days\s+IN\s*\(\s*0,\s*7,\s*14,\s*30\s*\)\s*\)/i.test(s));
    const backfillIdx = stmts.findIndex((s) => /DO\s+\$mig014_ws\$[\s\S]*information_schema\.columns[\s\S]*column_name\s*=\s*'extraction_targets'[\s\S]*EXECUTE\s+\$mig014_bf\$[\s\S]*UPDATE\s+public\.workspace_settings[\s\S]*\$mig014_bf\$[\s\S]*END\s+\$mig014_ws\$/i.test(s));
    const dropWsIdx = stmts.findIndex((s) => /ALTER\s+TABLE\s+public\.workspace_settings[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+min_save_count[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+watchlist_pins_related_limit[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+newborn_max_daily_campaigns[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+extraction_targets/i.test(s));

    assert.ok(addColsIdx >= 0, '014 must add taxonomy_refresh_days & taxonomy_scope_include_related');
    assert.ok(addChkIdx > addColsIdx, 'chk_ws_taxonomy_refresh_days must follow ADD COLUMN');
    assert.ok(backfillIdx > addChkIdx, 'guarded backfill must follow ADD COLUMN & constraint');
    assert.ok(dropWsIdx > backfillIdx, 'workspace_settings 4-column drop must follow guarded backfill');
    assert.match(stmts[backfillIdx], /jsonb_typeof\(extraction_targets\)\s*=\s*'object'/i);
    assert.match(stmts[backfillIdx], /\(extraction_targets->>'taxonomy_refresh_days'\)\s+IN\s*\(\s*'0',\s*'7',\s*'14',\s*'30'\s*\)/i);
    assert.match(stmts[backfillIdx], /jsonb_typeof\(extraction_targets->'taxonomy_scope_include_related'\)\s*=\s*'boolean'/i);

    // 3. newborn_runs normalize -> drop old constraint + 4 dead columns -> separate re-add chk_nr_run_type
    const normNrIdx = stmts.findIndex((s) => /UPDATE\s+public\.newborn_runs\s+SET\s+run_type\s*=\s*'discovery'\s+WHERE\s+run_type\s+NOT\s+IN\s*\(\s*'discovery',\s*'auto_cycle',\s*'scheduled_rehunt'\s*\)/i.test(s));
    const dropNrIdx = stmts.findIndex((s) => /ALTER\s+TABLE\s+public\.newborn_runs[\s\S]*DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+chk_nr_run_type[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+rookie_creators_count[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+auto_watchlisted_count[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+auto_promoted_count[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+snowball_hops_executed/i.test(s));
    const addNrChkIdx = stmts.findIndex((s) => /^ALTER\s+TABLE\s+public\.newborn_runs\s+ADD\s+CONSTRAINT\s+chk_nr_run_type\s+CHECK\s*\(\s*run_type\s+IN\s*\(\s*'discovery',\s*'auto_cycle',\s*'scheduled_rehunt'\s*\)\s*\)$/i.test(s.trim()));

    assert.ok(normNrIdx >= 0, '014 must normalize non-canonical newborn_runs.run_type');
    assert.ok(dropNrIdx > normNrIdx, 'newborn_runs drop constraint + 4 columns must follow UPDATE normalization');
    assert.ok(addNrChkIdx > dropNrIdx, 'newborn_runs separate ADD CONSTRAINT chk_nr_run_type must follow DROP');

    // 4. workspace_newborn_pins (2 cols), candidate_graph_nodes (3 cols), workspaces (owner_user_id)
    assert.match(body, /ALTER\s+TABLE\s+public\.workspace_newborn_pins[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+snowball_parent_pin_id[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+snowball_hop/i);
    assert.match(body, /ALTER\s+TABLE\s+public\.candidate_graph_nodes[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+individual_prod_score[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+recgpt_transition_score[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+sequence_role/i);
    assert.match(body, /ALTER\s+TABLE\s+public\.workspaces[\s\S]*DROP\s+COLUMN\s+IF\s+EXISTS\s+owner_user_id/i);
  });
});

describe('249.2 Historical Replay Guards on Migrations 003, 004, and 010', () => {
  it('guards 003 newborn_max_daily_campaigns without touching unconditional retention columns/constraint', async () => {
    const raw = await loadMigrationBytes(MIG003_FILE);
    assert.equal(raw.filter((b) => b === 13).length, 0);
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false);
    assert.ok(countNewlines(raw) <= 418);

    const text = raw.toString('utf8');
    const mig003 = getMigrationFiles().find((f) => f.version === '003');
    assert.deepEqual([validateMigrationContent(mig003, text).valid, validateMigrationContent(mig003, text).hasConcurrently], [true, false]);
    assert.notEqual(mig003.checksum, EXPECTED_SUPERSEDED_DIGESTS['003'], '003 on-disk checksum must reflect PR-08 guard update');

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const guardStmt = stmts.find((s) => /DO\s+\$mig003_guard\$/i.test(s));
    assert.ok(guardStmt, '003 must contain DO $mig003_guard$ block');
    assert.match(guardStmt, /IF\s+NOT\s+EXISTS\s*\([\s\S]*information_schema\.columns[\s\S]*table_schema\s*=\s*'public'[\s\S]*table_name\s*=\s*'workspace_settings'[\s\S]*column_name\s*=\s*'taxonomy_refresh_days'/i);
    assert.match(guardStmt, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+newborn_max_daily_campaigns\s+SMALLINT\s+NOT\s+NULL\s+DEFAULT\s+5/i);
    assert.match(guardStmt, /chk_ws_newborn_max_daily_campaigns/i);
    assert.equal(/retention_enabled|retention_days|chk_ws_retention_days/i.test(guardStmt), false, '003 guard must NEVER wrap retention_enabled/retention_days/chk_ws_retention_days');

    const unguardedStmts = stmts.filter((s) => s !== guardStmt);
    assert.equal(unguardedStmts.some((s) => /newborn_max_daily_campaigns/i.test(s)), false, '003 must have 0 unguarded newborn_max_daily_campaigns statements');
    assert.equal(unguardedStmts.some((s) => /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+retention_enabled\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+FALSE/i.test(s)), true);
    assert.equal(unguardedStmts.some((s) => /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+retention_days\s+SMALLINT\s+NOT\s+NULL\s+DEFAULT\s+95/i.test(s)), true);
    assert.equal(unguardedStmts.some((s) => /chk_ws_retention_days/i.test(s)), true);
  });

  it('guards 004 extraction_targets DEFAULT & UPDATE with nested dollar-quoting while keeping drops/autovacuum unconditional', async () => {
    const raw = await loadMigrationBytes(MIG004_FILE);
    assert.equal(raw.filter((b) => b === 13).length, 0);
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false);
    assert.ok(countNewlines(raw) <= 418);

    const text = raw.toString('utf8');
    const mig004 = getMigrationFiles().find((f) => f.version === '004');
    assert.deepEqual([validateMigrationContent(mig004, text).valid, validateMigrationContent(mig004, text).hasConcurrently], [true, false]);
    assert.notEqual(mig004.checksum, EXPECTED_SUPERSEDED_DIGESTS['004'], '004 on-disk checksum must reflect PR-08 guard update');

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const guardStmt = stmts.find((s) => /DO\s+\$mig004_guard\$/i.test(s));
    assert.ok(guardStmt, '004 must contain DO $mig004_guard$ block');
    assert.match(guardStmt, /IF\s+EXISTS\s*\([\s\S]*information_schema\.columns[\s\S]*table_schema\s*=\s*'public'[\s\S]*table_name\s*=\s*'workspace_settings'[\s\S]*column_name\s*=\s*'extraction_targets'/i);
    assert.match(guardStmt, /EXECUTE\s+\$mig004_def\$[\s\S]*ALTER\s+TABLE\s+public\.workspace_settings[\s\S]*ALTER\s+COLUMN\s+extraction_targets[\s\S]*SET\s+DEFAULT[\s\S]*\$mig004_def\$/i);
    assert.match(guardStmt, /EXECUTE\s+\$mig004_upd\$[\s\S]*UPDATE\s+public\.workspace_settings[\s\S]*extraction_targets\s*\?\s*'default_taxonomy_refresh_days'[\s\S]*-\s*'related_pins'\s*-\s*'default_taxonomy_refresh_days'[\s\S]*\$mig004_upd\$/i);

    const unguardedStmts = stmts.filter((s) => s !== guardStmt);
    assert.equal(unguardedStmts.some((s) => /\bextraction_targets\b/i.test(s)), false, '004 must have 0 unguarded extraction_targets references');
    assert.equal(unguardedStmts.some((s) => /DROP\s+COLUMN\s+IF\s+EXISTS\s+execution_mode/i.test(s)), true);
    assert.equal(unguardedStmts.some((s) => /ALTER\s+TABLE\s+public\.universal_master_pins\s+SET/i.test(s)), true);
    assert.equal(unguardedStmts.some((s) => /ALTER\s+TABLE\s+public\.pins_daily_metrics\s+SET/i.test(s)), true);
  });

  it('guards 010 workspace_settings extraction_targets backfill & strip while keeping keyword_folders.metadata unconditional', async () => {
    const raw = await loadMigrationBytes(MIG010_FILE);
    assert.equal(raw.filter((b) => b === 13).length, 0);
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false);
    assert.ok(countNewlines(raw) <= 418);

    const text = raw.toString('utf8');
    const mig010 = getMigrationFiles().find((f) => f.version === '010');
    assert.deepEqual([validateMigrationContent(mig010, text).valid, validateMigrationContent(mig010, text).hasConcurrently], [true, false]);
    assert.notEqual(mig010.checksum, EXPECTED_SUPERSEDED_DIGESTS['010'], '010 on-disk checksum must reflect PR-08 guard update');

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const guardStmt = stmts.find((s) => /DO\s+\$mig010_guard\$/i.test(s));
    assert.ok(guardStmt, '010 must contain DO $mig010_guard$ block');
    assert.match(guardStmt, /IF\s+EXISTS\s*\([\s\S]*information_schema\.columns[\s\S]*table_schema\s*=\s*'public'[\s\S]*table_name\s*=\s*'workspace_settings'[\s\S]*column_name\s*=\s*'extraction_targets'/i);
    assert.match(guardStmt, /EXECUTE\s+\$mig010_ins\$[\s\S]*INSERT\s+INTO\s+public\.workspace_dismissed_creators[\s\S]*FROM\s+public\.workspace_settings\s+ws[\s\S]*\$mig010_ins\$/i);
    assert.match(guardStmt, /EXECUTE\s+\$mig010_upd\$[\s\S]*UPDATE\s+public\.workspace_settings[\s\S]*extraction_targets\s*-\s*'dismissed_creator_handles'[\s\S]*\$mig010_upd\$/i);

    const unguardedStmts = stmts.filter((s) => s !== guardStmt);
    assert.equal(unguardedStmts.some((s) => /\bextraction_targets\b/i.test(s)), false, '010 must have 0 unguarded extraction_targets references');
    assert.equal(unguardedStmts.some((s) => /FROM\s+public\.keyword_folders\s+kf/i.test(s)), true, '010 keyword_folders INSERT must stay unconditional');
    assert.equal(unguardedStmts.some((s) => /UPDATE\s+public\.keyword_folders[\s\S]*metadata\s*-\s*'dismissed_creators'/i.test(s)), true, '010 keyword_folders UPDATE must stay unconditional');
    assert.equal((text.match(/jsonb_typeof\(raw\.elem\)\s*=\s*'string'/gi) || []).length, 2);
    assert.equal((text.match(/raw\.elem\s*#>>\s*'\{\}'/gi) || []).length, 2);
    assert.equal(/jsonb_array_elements_text/i.test(text), false);
  });
});

describe('249.3 Superseded-Checksum Allowlist & Fail-Closed Read-Only Runner Behavior', () => {
  it('locks strictly 4 versions (003/004/010/012) with exact 64-char lowercase hex SHA-256 digests and fails closed on all invalid inputs', () => {
    assert.strictEqual(RUNNER_SUPERSEDED_CHECKSUMS, SUPERSEDED_MIGRATION_CHECKSUMS);
    assert.strictEqual(runnerIsSuperseded, isSupersededMigrationChecksum);
    assert.equal(Object.isFrozen(SUPERSEDED_MIGRATION_CHECKSUMS), true);
    assert.deepEqual(Object.keys(SUPERSEDED_MIGRATION_CHECKSUMS).sort(), ['003', '004', '010', '012']);

    const hex64Re = /^[0-9a-f]{64}$/;
    for (const [ver, expectedHex] of Object.entries(EXPECTED_SUPERSEDED_DIGESTS)) {
      const set = SUPERSEDED_MIGRATION_CHECKSUMS[ver];
      assert.ok(set instanceof Set, `SUPERSEDED_MIGRATION_CHECKSUMS['${ver}'] must be a Set`);
      assert.equal(set.size, 1, `SUPERSEDED_MIGRATION_CHECKSUMS['${ver}'] must hold strictly 1 superseded digest`);
      const [actualHex] = [...set];
      assert.match(actualHex, hex64Re);
      assert.equal(actualHex, expectedHex);
      assert.equal(isSupersededMigrationChecksum(ver, expectedHex), true);
    }

    // Cross-version checks strictly rejected
    assert.equal(isSupersededMigrationChecksum('003', EXPECTED_SUPERSEDED_DIGESTS['004']), false);
    assert.equal(isSupersededMigrationChecksum('004', EXPECTED_SUPERSEDED_DIGESTS['010']), false);
    assert.equal(isSupersededMigrationChecksum('010', EXPECTED_SUPERSEDED_DIGESTS['012']), false);
    assert.equal(isSupersededMigrationChecksum('012', EXPECTED_SUPERSEDED_DIGESTS['003']), false);

    // Format, type, prototype, and unallowlisted version checks strictly rejected
    const d003 = EXPECTED_SUPERSEDED_DIGESTS['003'];
    for (const [ver, csum] of [
      ['003', d003.toUpperCase()],
      ['003', ` ${d003}`],
      ['003', `${d003} `],
      [' 003 ', d003],
      ['003', d003.slice(0, 63)],
      ['003', `${d003}a`],
      ['003', 'z'.repeat(64)],
      ['003', ''],
      ['003', null],
      ['003', undefined],
      [3, d003],
      [null, d003],
      ['001', d003],
      ['002', d003],
      ['005', d003],
      ['014', d003],
      ['015', d003],
      ['constructor', d003],
      ['toString', d003],
      ['__proto__', d003]
    ]) {
      assert.equal(isSupersededMigrationChecksum(ver, csum), false, `Must fail closed for (${JSON.stringify(ver)}, ${JSON.stringify(csum)})`);
    }
  });

  it('performs read-only skip for pre-PR-08/09A 003/004/010/012 digests without mutating schema_migrations and fails closed on tampered/cross-version mismatches', async () => {
    const files = getMigrationFiles();
    const baseApplied001To013 = files
      .filter((f) => Number(f.version) <= 13)
      .map((f) => ({
        version: f.version,
        name: f.name,
        checksum: EXPECTED_SUPERSEDED_DIGESTS[f.version] || f.checksum,
        applied_at: '2026-12-20T00:00:00.000Z'
      }));
    const expectedPending = EXPECTED_CANONICAL_MIGRATIONS
      .filter((m) => Number(m.version) > 13)
      .map((m) => [m.version, m.name]);

    // 1. Live pre-PR-08/09A/10 upgrade: skips 001..013 read-only (0 UPDATE/INSERT on 003/004/010/012) and applies pending >013
    const upgradeMock = makeRunnerSqlMock(baseApplied001To013);
    const upRes = await runMigrations({ sqlClient: upgradeMock.c });
    assert.equal(upRes.skipped, 13);
    assert.equal(upRes.applied, expectedPending.length);
    assert.equal(upgradeMock.smUpdates.length, 0, 'Superseded checksum skip must NEVER execute UPDATE schema_migrations');
    assert.deepEqual(
      upgradeMock.smInserts.map((r) => [r[0], r[1]]),
      expectedPending,
      'Only pending >013 migrations may write to schema_migrations'
    );
    for (const ver of ['003', '004', '010', '012']) {
      assert.deepEqual(upRes.details.find((d) => d.version === ver), { version: ver, status: 'skipped' });
    }

    // 2. Fail-closed on tampered checksum for 003, 004, 010, 012 and non-allowlisted 005
    for (const targetVer of ['003', '004', '010', '012', '005']) {
      const badRows = baseApplied001To013.map((r) => (r.version === targetVer ? { ...r, checksum: 'a'.repeat(64) } : r));
      const badMock = makeRunnerSqlMock(badRows);
      await assert.rejects(
        () => runMigrations({ sqlClient: badMock.c }),
        new RegExp(`Checksum mismatch for applied migration ${targetVer}`)
      );
      assert.equal(badMock.ddlExecuted.length, 0, `Tampered ${targetVer} must abort before executing any DDL`);
      assert.equal(badMock.smInserts.length, 0);
      assert.equal(badMock.smUpdates.length, 0);
    }

    // 3. Fail-closed on cross-version digest swap (e.g., 003 digest on 004, 004 digest on 010, 010 digest on 012, 012 digest on 003)
    for (const [targetVer, wrongDigestVer] of [['004', '003'], ['010', '004'], ['012', '010'], ['003', '012']]) {
      const swappedRows = baseApplied001To013.map((r) => (
        r.version === targetVer ? { ...r, checksum: EXPECTED_SUPERSEDED_DIGESTS[wrongDigestVer] } : r
      ));
      const swapMock = makeRunnerSqlMock(swappedRows);
      await assert.rejects(
        () => runMigrations({ sqlClient: swapMock.c }),
        new RegExp(`Checksum mismatch for applied migration ${targetVer}`)
      );
      assert.equal(swapMock.ddlExecuted.length, 0, `Cross-version digest on ${targetVer} must fail closed with 0 DDL`);
    }

    // 4. --force replays all canonical migrations cleanly and records current disk checksums for 001..015
    const forceMock = makeRunnerSqlMock(baseApplied001To013);
    const forceRes = await runMigrations({ sqlClient: forceMock.c, force: true });
    assert.equal(forceRes.applied, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.equal(forceRes.skipped, 0);
    assert.deepEqual(
      forceMock.smInserts.map((r) => [r[0], r[1], r[2]]),
      files.map((f) => [f.version, f.name, f.checksum])
    );
  });
});

const parseMod = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

describe('249.4 Gate G5 Lexical SQL-Context, Public Shell & Verifier Hardening (P1-1, P1-2, P2-1..P2-4)', () => {
  it('closes all P1-1 production SQL idioms, P1-2 lexical scoping bugs & P2-1/P2-2 edge vectors', async () => {
    const mustCatch = [
      ['buildSqlOrFrag t+raw', "import { buildSqlOrFrag } from '../../lib/sql-fragments.mjs'; export const q = (sql) => buildSqlOrFrag(sql, (t, raw) => t`SELECT extraction_targets, ${raw('ws.min_save_count')} FROM workspace_settings ws`);"],
      ['buildSqlOrFrag aliased', "import { buildSqlOrFrag as bsof } from '../../lib/sql-fragments.mjs'; export const q = (sql) => bsof(sql, (t, r) => t`SELECT ${r('ws.extraction_targets')} FROM workspace_settings ws`);"],
      ['execComposedSql call', "import { execComposedSql } from '../../lib/sql-fragments.mjs'; export const q = (sql) => execComposedSql(sql, ['SELECT min_save_count FROM workspace_settings']);"],
      ['sqlFrag call', "import { sqlFrag } from '../../lib/sql-fragments.mjs'; export const q = () => sqlFrag(['SELECT extraction_targets FROM workspace_settings']);"],
      ['fragSqlAdapter call', "import { fragSqlAdapter } from '../../lib/sql-fragments.mjs'; export const q = () => fragSqlAdapter(['SELECT newborn_max_daily_campaigns FROM workspace_settings']);"],
      ['shardModSql col', "import { shardModSql } from '../../lib/sql-guards.mjs'; export const q = (sql) => shardModSql(sql, 'ws.min_save_count', 0, 20);"],
      ['assertSafeSqlColumn', "import { assertSafeSqlColumn } from '../../lib/sql-guards.mjs'; export const q = () => assertSafeSqlColumn('ws.extraction_targets');"],
      ['resolveOptionalColumnExpr', "import { resolveOptionalColumnExpr } from '../../lib/sql-guards.mjs'; export const q = () => resolveOptionalColumnExpr('ws.watchlist_pins_related_limit');"],
      ['sql.noRetry tag', 'export const q = (sql) => sql.noRetry`SELECT extraction_targets FROM workspace_settings`;'],
      ['sql.bind tag', 'export const q = (sql) => sql.bind(null)`SELECT min_save_count FROM workspace_settings`;'],
      ['runInSavepoint sp', "export const q = (tx) => runInSavepoint(tx, 's1', (sp) => sp`SELECT min_save_count FROM workspace_settings`);"],
      ['tx.savepoint sp', "export const q = (tx) => tx.savepoint('s1', (sp) => sp`SELECT extraction_targets FROM workspace_settings`);"],
      ['sql.reserve conn', 'export const q = async (sql) => { const reservedConn = await sql.reserve(); return reservedConn`SELECT extraction_targets FROM workspace_settings`; };'],
      ['postgres sql(col)', "export const q = (sql) => sql('extraction_targets');"],
      ['postgres tx(row,col)', "export const q = (tx, row) => tx(row, 'min_save_count');"],
      ['postgres sql([col])', "export const q = (sql) => sql(['watchlist_pins_related_limit']);"],
      ['param sql(col)+wid', "export const q = (sql, wid) => { const col = 'extraction_targets'; return sql`SELECT ${sql(col)} FROM workspace_settings WHERE workspace_id = ${wid}`; };"],
      ['unsafe.apply arrayVar', "export const q = (tx) => { const args = ['SELECT min_save_count']; return tx.unsafe.apply(tx, args); };"],
      ['Reflect.apply arrayVar', "export const q = (tx) => { const args = ['SELECT min_save_count']; return Reflect.apply(tx.unsafe, tx, args); };"],
      ['P1-2 multi-fn same var', "export const a = () => { const query = 'SELECT 1'; return query; }; export const b = (tx) => { const query = 'SELECT extraction_targets FROM workspace_settings'; return tx.unsafe(query); };"],
      ['P2-1 mixed-dyn tpl', "export const q = (sql, wid) => sql`SELECT * FROM ${'cluster_arbitrage'}_metrics WHERE workspace_id = ${wid}`;"],
      ['P2-1 mixed-dyn concat', "export const q = (p) => p + 'cluster_' + 'arbitrage_metrics';"]
    ];
    for (const [label, src] of mustCatch) {
      assert.ok(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/probe.mjs').length > 0, `Gate G5 must catch ${label}`);
    }

    const mustAllow = [
      ['P1-2 shadowed col param', "export const ui = () => { const col = 'extraction_targets'; return col; }; export const run = (tx, col) => tx.unsafe(col);"],
      ['P1-2 top-level shadowed col', "const col = 'extraction_targets'; export const run = (tx, col) => [col, tx.unsafe(col)];"],
      ['P1-2 shadowed fn param', "export const a = (tx) => { const fn = tx.unsafe; return fn('SELECT 1'); }; export const b = (fn) => fn('extraction_targets');"],
      ['P2-2 bound JS param in sql tag', "export const q = (sql, searchParams) => sql`SELECT * FROM workspace_newborn_pins WHERE save_count >= ${Number(searchParams.get('min_save_count') || 0)}`;"],
      ['P2-2 non-sql tags ctx/txt/feedback', 'export const a = (ctx, txt, feedback) => [ctx`extraction_targets`, txt`min_save_count`, feedback`extraction_targets`];']
    ];
    for (const [label, src] of mustAllow) {
      assert.deepEqual(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/ok.mjs'), [], `Gate G5 must NOT false-positive on ${label}`);
    }

    // P2-1: public/pae-shell.js must be enforced by Gate G5 in check-module-dag.mjs
    await withTempSyntheticRepo('pae-g5-pub-', {
      'public/pae-shell.js': "window.__BAD__ = 'owner_user_id';\n",
      'src/server.mjs': 'export const ok = 1;\n'
    }, (root) => {
      const rep = verifyAcyclicModuleDag(root, { checkDeadExports: false });
      assert.equal(rep.ok, false);
      assert.ok(rep.retiredSymbolViolations.some((v) => v.includes('public/pae-shell.js') && v.includes('owner_user_id')));
    });
  });

  it('enforces P2-4 promoted settings bounds and cam_dropped PG_RO assertions cleanly', () => {
    const baseSettings = { success: true, workspace_id: 1, settings: { min_repin_count: 1500, default_serp_top_n: 25 } };
    assert.equal(evaluateWorkspaceSettingsPayload(baseSettings).pass, true);
    assert.equal(evaluateWorkspaceSettingsPayload({ ...baseSettings, settings: { ...baseSettings.settings, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true } }).pass, true);
    assert.equal(evaluateWorkspaceSettingsPayload({ ...baseSettings, settings: { ...baseSettings.settings, taxonomy_refresh_days: 5 } }).pass, false);
    assert.equal(evaluateWorkspaceSettingsPayload({ ...baseSettings, settings: { ...baseSettings.settings, taxonomy_scope_include_related: 'true' } }).pass, false);

    assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: true, cam_dropped: true })).pass, true);
    assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: true, cam_dropped: false })).pass, false);
    assert.equal(evaluateRemotePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: true, cam_dropped: true })).pass, true);
    assert.equal(evaluateRemotePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: true, cam_dropped: false })).pass, false);
  });
});
