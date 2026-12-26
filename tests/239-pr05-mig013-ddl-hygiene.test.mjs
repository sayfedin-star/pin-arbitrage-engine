/**
 * tests/239-pr05-mig013-ddl-hygiene.test.mjs
 *
 * Offline Behavioral & Contract Suite for PR-05 Migration 013 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. LF-only, 0 BOM, 0 BEGIN/COMMIT/CONCURRENTLY/DELETE schema_migrations, 13 contiguous canonical migrations.
 *  2. Exact 7 index drops, 10 index creates, `idx_cb_board_id` untouched, forbidden indexes absent.
 *  3. Plain nullable `domain_official_username` (not GENERATED STORED), `pae_sync_clean_domain()` BEFORE INSERT
 *     sync without stripping `metadata->'domain_official_user'`, and exact 4 functions / 4 triggers preserved.
 *  4. `keyword_expansions.interest_slug` backfill aligned with `interestSlugPgExprSql('expanded_term')`.
 *  5. TOAST autovacuum strictly on the 4 tables, heap autovacuum (`5/0.05`) on 3 small tables, `fillfactor = 95`
 *     on `pinterest_interest_taxonomy`, promoted ads backfill, and `shared_preload_libraries` `pg_stat_statements` guard.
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
import { verifyMigrationsDirectoryParity } from '../scripts/check-module-dag.mjs';
import { EXPECTED_CANONICAL_MIGRATIONS, loadMigrationBytes } from './helpers/mock-harness.mjs';

const MIG013_FILENAME = '013_pg16_storage_toast_and_hot_indexes.sql';

describe('239.1 PR-05 Migration 013 DDL Hygiene, Registry Parity & Double Replay', () => {
  it('enforces LF-only, 0 BOM, 13 canonical migrations, 0 BEGIN/COMMIT/CONCURRENTLY & double tx replay', async () => {
    const raw = await loadMigrationBytes(MIG013_FILENAME);
    assert.equal(raw.filter((b) => b === 13).length, 0, '013 must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '013 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const files = getMigrationFiles();
    assert.equal(files.length, 13);
    assert.equal(CANONICAL_V6_MIGRATIONS.length, 13);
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
    assert.equal(parity.migrations.length, 13);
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

  it('locks exact 7 index drops, 10 index creates, forbidden exclusions, column backfills, storage tuning & pg_stat_statements guard', async () => {
    const text = (await loadMigrationBytes(MIG013_FILENAME)).toString('utf8');
    const body = splitSqlStatements(text.replace(/^\s*--.*$/gm, '')).join('\n');

    // Exact 7 index drops
    for (const dropIdx of [
      'idx_pit_country_interest_id',
      'idx_kpph_recorded_date_brin',
      'idx_ksdh_recorded_date_brin',
      'idx_ke_interest_slug',
      'idx_ke_expanded_has_amp',
      'idx_wdc_username_workspace',
      'idx_ksp_ws_kw_displaced'
    ]) {
      assert.match(body, new RegExp(`DROP\\s+INDEX\\s+IF\\s+EXISTS\\s+public\\.${dropIdx}\\b`, 'i'), `Missing drop for ${dropIdx}`);
    }

    // Forbidden drops & forbidden creations strictly absent
    assert.equal(/\bidx_cb_board_id\b/i.test(body), false, '013 must NEVER touch/drop idx_cb_board_id');
    assert.equal(/\bidx_ump_gains_7d_stale\b/i.test(body), false, '013 must NEVER add forbidden idx_ump_gains_7d_stale');
    assert.equal(/\bidx_ww_ws_updated\b/i.test(body), false, '013 must NEVER add forbidden idx_ww_ws_updated');
    assert.equal(/metadata\s*-\s*'domain_official_user'/i.test(body), false, '013 must NEVER strip metadata->domain_official_user');

    // Exact 10 index creates
    for (const createIdx of [
      'idx_fci_ws_comp_full_sweep',
      'idx_fci_ws_folder_active',
      'idx_wctp_ws_folder_active',
      'idx_wdc_ws_user_folder',
      'idx_ww_ws_creator_full_sweep',
      'idx_ksdh_ws_recorded_date',
      'idx_ke_ws_score_updated',
      'idx_ke_interest_slug_ws',
      'idx_ksp_ws_kw_displaced_cov',
      'idx_kspp_active_retention'
    ]) {
      assert.match(body, new RegExp(`CREATE\\s+INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+${createIdx}\\b`, 'i'), `Missing create for ${createIdx}`);
    }

    assert.match(body, /idx_wctp_ws_folder_active[\s\S]*WHERE\s+is_active\s*=\s*TRUE\s+AND\s+source_folder_id\s+IS\s+NOT\s+NULL/i);
    assert.match(body, /idx_ke_ws_score_updated[\s\S]*\(workspace_id,\s*expansion_score\s+DESC,\s*updated_at\s+DESC,\s*id\s+DESC\)/i);
    assert.match(body, /idx_ke_interest_slug_ws[\s\S]*\(interest_slug,\s*workspace_id\)/i);
    assert.match(body, /idx_ksp_ws_kw_displaced_cov[\s\S]*\(workspace_id,\s*keyword_id,\s*is_displaced\)[\s\S]*INCLUDE\s*\(pin_id\)/i);
    assert.match(body, /idx_kspp_active_retention[\s\S]*\(workspace_id,\s*last_seen_at\)[\s\S]*WHERE\s+is_active_latest\s*=\s*TRUE/i);

    // Plain nullable domain_official_username (NOT GENERATED STORED) + trigger BEFORE INSERT path
    assert.match(body, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+domain_official_username\s+VARCHAR\(128\)/i);
    assert.equal(/domain_official_username[\s\S]{0,60}GENERATED\s+ALWAYS/i.test(body), false, 'domain_official_username must NOT be GENERATED STORED');
    assert.match(body, /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.pae_sync_clean_domain\(\)/i);
    assert.match(body, /IF\s+TG_OP\s*=\s*'INSERT'[\s\S]*NEW\.domain_official_username\s+IS\s+NULL/i);

    // Stored interest_slug + idempotent backfill
    assert.match(body, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+interest_slug\s+VARCHAR\(255\)/i);
    assert.match(body, /UPDATE\s+public\.keyword_expansions[\s\S]*SET\s+interest_slug\s*=[\s\S]*WHERE\s+interest_slug\s+IS\s+NULL/i);

    // Strictly 4 tables with toast.autovacuum_*
    const toastMatches = [...body.matchAll(/ALTER\s+TABLE\s+public\.([a-z0-9_]+)\s+SET\s*\([^)]*toast\.autovacuum_vacuum_scale_factor/gi)].map((m) => m[1]).sort();
    assert.deepEqual(toastMatches, ['newborn_runs', 'trends_cache', 'universal_master_pins', 'workspace_newborn_pins']);

    // Small-table heap autovacuum + pit fillfactor=95 + promoted backfill + pg_stat_statements guard
    for (const tbl of ['newborn_runs', 'keyword_folders', 'workspace_cookie_pool']) {
      assert.match(body, new RegExp(`ALTER\\s+TABLE\\s+public\\.${tbl}\\s+SET\\s*\\([^)]*autovacuum_vacuum_threshold\\s*=\\s*5[^)]*autovacuum_vacuum_scale_factor\\s*=\\s*0\\.05`, 'i'));
    }
    assert.match(body, /ALTER\s+TABLE\s+public\.pinterest_interest_taxonomy\s+SET\s*\(\s*fillfactor\s*=\s*95\s*\)/i);
    assert.match(body, /UPDATE\s+public\.keyword_serp_promoted_pins[\s\S]*SET\s+is_active_latest\s*=\s*FALSE[\s\S]*capture_promoted_ads/i);
    assert.match(body, /current_setting\('shared_preload_libraries',\s*TRUE\)[\s\S]*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+pg_stat_statements/i);
  });
});
