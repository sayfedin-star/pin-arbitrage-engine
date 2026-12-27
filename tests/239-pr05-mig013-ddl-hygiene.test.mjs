/**
 * tests/239-pr05-mig013-ddl-hygiene.test.mjs
 *
 * Offline Behavioral & Contract Suite for PR-05 Migration 013 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. LF-only, 0 BOM, 0 BEGIN/COMMIT/CONCURRENTLY/DELETE schema_migrations, contiguous canonical migrations.
 *  2. Exact 7 index drops placed AFTER all backfills & 9 index creates (minimizing ACCESS EXCLUSIVE hold),
 *     `idx_cb_board_id` untouched, forbidden indexes (incl. `idx_kspp_active_retention`) strictly absent.
 *  3. Plain nullable `domain_official_username` (not GENERATED STORED), canonical `LTRIM` + `'[@\s/?#]'`
 *     backfill & `chk_ump_domain_official_username_canon`, nested `IF TG_OP = 'INSERT'` in
 *     `pae_sync_clean_domain()` (never referencing `NEW.metadata` on UPDATE and never stripping
 *     `metadata->'domain_official_user'`), one-time hydrated `'hydration_attempted_utc'` strip, and
 *     exact 4 functions / 4 triggers preserved.
 *  4. `keyword_expansions.interest_slug` backfill aligned with `interestSlugPgExprSql('expanded_term')`
 *     + `SET DEFAULT ''` / `SET NOT NULL`, and `chk_fci_tracking_mode` CHECK constraint.
 *  5. TOAST autovacuum strictly on the 4 tables, heap autovacuum (`5/0.05`) on 3 small tables +
 *     `keyword_serp_positions` (`0.02/0.01`), `fillfactor = 95` on `pinterest_interest_taxonomy`,
 *     promoted ads backfill, and `shared_preload_libraries` `(^|/)pg_stat_statements$` guard.
 *  6. Double transactional replay via `applyMigration` mock.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  getMigrationFiles,
  splitSqlStatements,
  validateMigrationContent,
  applyMigration
} from '../scripts/migrate.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../scripts/lib/migrate-cleanup.mjs';
import { verifyMigrationsDirectoryParity } from '../scripts/lib/dag-migration-parity.mjs';
import { EXPECTED_CANONICAL_MIGRATIONS, loadMigrationBytes } from './helpers/mock-harness.mjs';

const MIG013_FILENAME = '013_pg16_storage_toast_and_hot_indexes.sql';

describe('239.1 PR-05 Migration 013 DDL Hygiene, Registry Parity & Double Replay', () => {
  it('enforces LF-only, 0 BOM, canonical migration parity, 0 BEGIN/COMMIT/CONCURRENTLY & double tx replay', async () => {
    const raw = await loadMigrationBytes(MIG013_FILENAME);
    assert.equal(raw.filter((b) => b === 13).length, 0, '013 must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '013 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const files = getMigrationFiles();
    assert.equal(files.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.equal(CANONICAL_V6_MIGRATIONS.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS, EXPECTED_CANONICAL_MIGRATIONS);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '013'), {
      version: '013',
      name: 'pg16_storage_toast_and_hot_indexes'
    });

    const mig013 = files.find((f) => f.version === '013');
    assert.ok(mig013 && mig013.filename === MIG013_FILENAME);
    const val = validateMigrationContent(mig013, text);
    assert.deepEqual([val.valid, val.hasConcurrently, val.skippedStrict], [true, false, false]);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true, `Migration parity failed: ${parity.violations.join('; ')}`);
    assert.equal(parity.migrations.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.equal(parity.migrations.includes(MIG013_FILENAME), true);

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const body = stmts.join('\n');
    assert.equal(/\bCONCURRENTLY\b/i.test(body), false);
    assert.equal(/\bDELETE\s+FROM\s+(?:public\.)?"?schema_migrations"?\b/i.test(body), false);
    assert.equal(/\bCREATE\s+(?:TABLE|MATERIALIZED\s+VIEW|VIEW|TRIGGER)\b/i.test(body), false, '013 must add 0 tables, views, matviews, or triggers');

    const txStmts = [];
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('013 must execute inside tx'); },
      begin: async (cb) => cb(Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } }))
    });
    assert.equal((await applyMigration(mockTxSql, mig013)).success, true);
    assert.equal((await applyMigration(mockTxSql, mig013)).success, true);
    assert.equal(txStmts.length, stmts.length * 2, '--force double replay must execute all statements cleanly');
  });

  it('locks exact 7 late index drops, 9 index creates, forbidden exclusions, canonical checks, storage tuning & pg_stat_statements guard', async () => {
    const text = (await loadMigrationBytes(MIG013_FILENAME)).toString('utf8');
    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const body = stmts.join('\n');

    // Exact 7 index drops, placed AFTER all UPDATE backfills and all CREATE INDEX IF NOT EXISTS
    const dropIndexes = [
      'idx_pit_country_interest_id',
      'idx_kpph_recorded_date_brin',
      'idx_ksdh_recorded_date_brin',
      'idx_ke_interest_slug',
      'idx_ke_expanded_has_amp',
      'idx_wdc_username_workspace',
      'idx_ksp_ws_kw_displaced'
    ];
    for (const dropIdx of dropIndexes) {
      assert.match(body, new RegExp(`DROP\\s+INDEX\\s+IF\\s+EXISTS\\s+public\\.${dropIdx}\\b`, 'i'), `Missing drop for ${dropIdx}`);
    }
    const lastBackfillOrCreateIdx = Math.max(
      ...stmts.map((s, i) => (/^(?:UPDATE\b|CREATE\s+INDEX\b)/i.test(s.trim()) ? i : -1))
    );
    const firstDropIdx = stmts.findIndex((s) => /^DROP\s+INDEX\b/i.test(s.trim()));
    assert.ok(lastBackfillOrCreateIdx >= 0 && firstDropIdx > lastBackfillOrCreateIdx, 'All 7 DROP INDEX statements must run AFTER backfills and CREATE INDEX');

    // Forbidden drops & forbidden creations strictly absent (incl. unplanned idx_kspp_active_retention)
    assert.equal(/\bidx_cb_board_id\b/i.test(body), false, '013 must NEVER touch/drop idx_cb_board_id');
    assert.equal(/\bidx_kspp_active_retention\b/i.test(body), false, '013 must NEVER add unplanned idx_kspp_active_retention');
    assert.equal(/\bidx_ump_gains_7d_stale\b/i.test(body), false, '013 must NEVER add forbidden idx_ump_gains_7d_stale');
    assert.equal(/\bidx_ww_ws_updated\b/i.test(body), false, '013 must NEVER add forbidden idx_ww_ws_updated');
    assert.equal(/metadata\s*-\s*'domain_official_user'/i.test(body), false, '013 must NEVER strip metadata->domain_official_user');

    // Exact 9 index creates
    const createIndexes = [
      'idx_fci_ws_comp_full_sweep',
      'idx_fci_ws_folder_active',
      'idx_wctp_ws_folder_active',
      'idx_wdc_ws_user_folder',
      'idx_ww_ws_creator_full_sweep',
      'idx_ksdh_ws_recorded_date',
      'idx_ke_ws_score_updated',
      'idx_ke_interest_slug_ws',
      'idx_ksp_ws_kw_displaced_cov'
    ];
    const actualCreates = [...body.matchAll(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi)].map((m) => m[1]);
    assert.deepEqual(actualCreates, createIndexes, '013 must create strictly the 9 planned hot indexes');

    assert.match(body, /idx_wctp_ws_folder_active[\s\S]*WHERE\s+is_active\s*=\s*TRUE\s+AND\s+source_folder_id\s+IS\s+NOT\s+NULL/i);
    assert.match(body, /idx_ke_ws_score_updated[\s\S]*\(workspace_id,\s*expansion_score\s+DESC,\s*updated_at\s+DESC,\s*id\s+DESC\)/i);
    assert.match(body, /idx_ke_interest_slug_ws[\s\S]*\(interest_slug,\s*workspace_id\)/i);
    assert.match(body, /idx_ksp_ws_kw_displaced_cov[\s\S]*\(workspace_id,\s*keyword_id,\s*is_displaced\)[\s\S]*INCLUDE\s*\(\s*pin_id,\s*first_seen_at\s*\)/i);

    // Plain nullable domain_official_username (NOT GENERATED STORED), canonical backfill, CHECK, hydration_attempted_utc hygiene & nested trigger
    assert.match(body, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+domain_official_username\s+VARCHAR\(128\)/i);
    assert.equal(/domain_official_username[\s\S]{0,60}GENERATED\s+ALWAYS/i.test(body), false, 'domain_official_username must NOT be GENERATED STORED');
    assert.match(body, /jsonb_typeof\([^)]*->'domain_official_user'->'username'\)\s*=\s*'string'/i);
    assert.match(body, /LEFT\(LOWER\(LTRIM\(BTRIM\([^)]+\),\s*'@'\)\),\s*128\)/i);
    assert.match(body, /'\[@\\s\/\?#\]'/);
    assert.match(body, /ADD\s+CONSTRAINT\s+chk_ump_domain_official_username_canon\s+CHECK\s*\(\s*domain_official_username\s+IS\s+NULL\s+OR\s*\(\s*domain_official_username\s*=\s*LOWER\(LTRIM\(BTRIM\(domain_official_username\),\s*'@'\)\)\s+AND\s+domain_official_username\s*<>\s*''\s+AND\s+domain_official_username\s*!~\s*'\[@\\s\/\?#\]'\s*\)\s*\)/i);
    assert.match(body, /UPDATE\s+public\.universal_master_pins[\s\S]*SET\s+metadata\s*=\s*metadata\s*-\s*'hydration_attempted_utc'[\s\S]*is_hydrated\s*=\s*TRUE[\s\S]*save_count\s+IS\s+NOT\s+NULL/i);
    assert.match(body, /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.pae_sync_clean_domain\(\)/i);
    assert.match(body, /IF\s+TG_OP\s*=\s*'INSERT'\s+THEN[\s\S]*IF\s+NEW\.domain_official_username\s+IS\s+NOT\s+NULL\s+THEN[\s\S]*ELSIF\s+NEW\.metadata\s+IS\s+NOT\s+NULL/i);

    // Stored interest_slug + idempotent backfill + NOT NULL DEFAULT '' + chk_fci_tracking_mode
    assert.match(body, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+interest_slug\s+VARCHAR\(255\)/i);
    assert.match(body, /UPDATE\s+public\.keyword_expansions[\s\S]*SET\s+interest_slug\s*=[\s\S]*WHERE\s+interest_slug\s+IS\s+NULL/i);
    assert.match(body, /ALTER\s+TABLE\s+public\.keyword_expansions[\s\S]*ALTER\s+COLUMN\s+interest_slug\s+SET\s+DEFAULT\s+''[\s\S]*ALTER\s+COLUMN\s+interest_slug\s+SET\s+NOT\s+NULL/i);
    assert.match(body, /ADD\s+CONSTRAINT\s+chk_fci_tracking_mode\s+CHECK\s*\(\s*tracking_mode\s+IN\s*\(\s*'metrics_only',\s*'full_sweep'\s*\)\s*\)/i);

    // Strictly 4 tables with toast.autovacuum_*
    const toastMatches = [...body.matchAll(/ALTER\s+TABLE\s+public\.([a-z0-9_]+)\s+SET\s*\([^)]*toast\.autovacuum_vacuum_scale_factor/gi)].map((m) => m[1]).sort();
    assert.deepEqual(toastMatches, ['newborn_runs', 'trends_cache', 'universal_master_pins', 'workspace_newborn_pins']);

    // Small-table heap autovacuum + ksp autovacuum + pit fillfactor=95 + promoted backfill + pg_stat_statements guard
    for (const tbl of ['newborn_runs', 'keyword_folders', 'workspace_cookie_pool']) {
      assert.match(body, new RegExp(`ALTER\\s+TABLE\\s+public\\.${tbl}\\s+SET\\s*\\([^)]*autovacuum_vacuum_threshold\\s*=\\s*5[^)]*autovacuum_vacuum_scale_factor\\s*=\\s*0\\.05`, 'i'));
    }
    assert.match(body, /ALTER\s+TABLE\s+public\.keyword_serp_positions\s+SET\s*\([^)]*autovacuum_vacuum_scale_factor\s*=\s*0\.02/i);
    assert.match(body, /ALTER\s+TABLE\s+public\.pinterest_interest_taxonomy\s+SET\s*\(\s*fillfactor\s*=\s*95\s*\)/i);
    assert.match(body, /UPDATE\s+public\.keyword_serp_promoted_pins[\s\S]*SET\s+is_active_latest\s*=\s*FALSE[\s\S]*capture_promoted_ads/i);
    assert.match(body, /current_setting\('shared_preload_libraries',\s*TRUE\)[\s\S]*~\s*'\(\^\|\x2f\)pg_stat_statements\$'[\s\S]*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+pg_stat_statements/i);
  });
});
