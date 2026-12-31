/**
 * tests/197-pr43-multisurface-autolink-stage4-mig008.test.mjs
 *
 * PR #43 Wave 1 Behavioral & SQL-Contract Verification Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. Migration `008_creator_deltas_3d.sql` hygiene, dynamic registry parity & idempotent tx replay.
 *  2. Unified 5-surface x 3-col Creators SSOT (zero UMP seq scans, zero CGN, zero domain_official_user
 *     in folder auto-linking) wired across Stage 4, Stage 1 consolidate, due-probe & orphan reaping.
 *  3. Stage 4 workflow cache invalidation includes `"folders"`.
 *  4. Safe, idempotent zero-crawl Backfill & Ghost-Cleanup CLI (dry-run/apply, guards, WS1 === WSN).
 *  5. `delta_reach_3d` & `delta_views_3d` calculation, 10M+ ceiling suppression & SQL persistence.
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
import {
  buildPinCreatorHandlesLateralSql,
  buildFolderFiveSurfaceCreatorHandlesSql
} from '../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import {
  collectDueCreatorMetricsUsernames,
  loadDueCreatorMetricsTargets,
  loadCreatorHistoryBaselinesBatch,
  upsertCreatorProfileMetricsBatch
} from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { buildCreatorProfileMetricRecord } from '../src/modules/creators/creator-profile-metric-builder.mjs';
import {
  inspectFolderFiveSurfaceHandlesForTest,
  cleanupGhostAutoLinkedCreatorsSqlForTest,
  runCampaignCreatorsBackfillAndCleanup
} from '../scripts/lib/creator-profile-metrics-backfill.mjs';
import {
  parseBackfillCliArgsForTest,
  runBackfillCliForTest
} from '../scripts/backfill-campaign-creators.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-profile-flush.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { probeCreatorsDue } from '../src/modules/fanout/fanout-due-probes.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../src/modules/workspaces/entity-lifecycle.mjs';
import {
  loadCompetitorHistoryBaselines,
  computeCompetitorProfileMetrics
} from '../src/modules/creators/competitors-profile-sync-helpers.mjs';
import {
  upsertTrackedCompetitorProfileSql,
  upsertSyncedCompetitorProfileSql
} from '../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { syncCompetitorProfile } from '../src/modules/creators/competitors-profile-sync.mjs';
import { persistCompetitorSyncArtifacts } from '../src/modules/creators/competitors-sync-persist.mjs';
import { folderDetailCache } from '../src/lib/cache-registry.mjs';
import {
  createMockSql,
  loadMigrationBytes,
  loadWorkflowText
} from './helpers/mock-harness.mjs';

function unwrapJsonb(v) {
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_) { return v; }
  }
  return v?.value ?? v;
}

describe('197.1 Migration 008_creator_deltas_3d.sql Hygiene, Registry & Replay', () => {
  it('enforces LF-only, 0 BOM, idempotent ADD COLUMN IF NOT EXISTS, dynamic registry parity & tx apply', async () => {
    const raw = await loadMigrationBytes('008_creator_deltas_3d.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '008 must be strictly LF-only (0 CR bytes)');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '008 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const files = getMigrationFiles();
    const mig008 = files.find((f) => f.version === '008');
    assert.ok(mig008 && mig008.filename === '008_creator_deltas_3d.sql');
    const reg008 = CANONICAL_V6_MIGRATIONS.find((m) => m.version === '008');
    assert.equal(reg008?.version, '008');
    assert.equal(reg008?.name, 'creator_deltas_3d');

    const val = validateMigrationContent(mig008, text);
    assert.equal(val.valid, true);
    assert.equal(val.hasConcurrently, false);

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    assert.equal(stmts.length, 1, '008 must contain 1 idempotent ALTER TABLE statement');
    assert.match(stmts[0], /ALTER TABLE public\.competitor_profiles/i);
    assert.match(stmts[0], /ADD COLUMN IF NOT EXISTS delta_reach_3d BIGINT DEFAULT 0/i);
    assert.match(stmts[0], /ADD COLUMN IF NOT EXISTS delta_views_3d BIGINT DEFAULT 0/i);
    assert.equal(/\b(?:BEGIN|COMMIT|CONCURRENTLY|DELETE\s+FROM\s+(?:public\.)?schema_migrations)\b/i.test(stmts[0]), false);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true, `Migration parity failed: ${parity.violations.join('; ')}`);
    assert.equal(parity.migrations.includes('008_creator_deltas_3d.sql'), true);

    const txStmts = [];
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('008 must execute inside tx'); },
      begin: async (cb) => cb(Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } }))
    });
    assert.equal((await applyMigration(mockTxSql, mig008)).success, true);
    assert.equal((await applyMigration(mockTxSql, mig008)).success, true);
    assert.equal(txStmts.length, 2, '--force replay executes idempotent ALTER TABLE twice cleanly');
  });
});

describe('197.2 Unified 5-Surface x 4-Col Creators SSOT Across All 4 Consumers', () => {
  it('extracts all 4 pin creator cols across all 5 promoted surfaces with 0 UMP seq scan, 0 CGN & relational dismissal anti-join', async () => {
    const spy = createMockSql(() => []);
    const latCanonical = buildPinCreatorHandlesLateralSql(spy);
    assert.match(latCanonical.text, /ump\.creator_username[\s\S]*ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*domain_official_user/i);
    assert.match(latCanonical.text, /AS h\(raw_username, is_origin_creator, is_saved_by_pinner, is_domain_owner\)/i);

    const surfFrag = buildCampaignFiveSurfacePinsSql(spy, { foldersCteAlias: 'eligible_folders' });
    assert.match(surfFrag.text, /ksp\.is_displaced = FALSE/i);
    assert.match(surfFrag.text, /ksp\.is_displaced = TRUE/i);
    assert.match(surfFrag.text, /workspace_newborn_pins wnp[\s\S]*wnp\.folder_id = eligible_folders\.folder_id/i);
    assert.match(surfFrag.text, /wnp\.folder_id IS NULL/i);
    assert.match(surfFrag.text, /campaign_tracked_pins ctp[\s\S]*ctp\.source_type IN \('search', 'newborn', 'related'\)/i);
    assert.equal(/candidate_graph_nodes/i.test(surfFrag.text), false, 'SSOT must strictly exclude raw candidate_graph_nodes');

    const folderHandlesFrag = buildFolderFiveSurfaceCreatorHandlesSql(spy, {
      workspaceId: 2, folderId: 14, keywordId: 33, excludedHandles: ['@BlockedUser'], excludeExistingProfiles: true
    });
    assert.match(folderHandlesFrag.text, /distinct_surface_pins AS MATERIALIZED[\s\S]*JOIN universal_master_pins ump ON ump\.pin_id = dsp\.pin_id/i);
    assert.match(folderHandlesFrag.text, /ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*domain_official_user/i);
    assert.match(folderHandlesFrag.text, /NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc/i);
    assert.match(folderHandlesFrag.text, /NOT EXISTS \(SELECT 1 FROM competitor_profiles cp_ex/i);
    assert.equal(/candidate_graph_nodes/i.test(folderHandlesFrag.text), false);

    // linkEligibleCampaignCreatorsToFoldersSql: dry-run (0 INSERT) + apply (cache invalidation)
    const drySql = createMockSql(() => [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }]);
    const dryRes = await linkEligibleCampaignCreatorsToFoldersSql(drySql, { workspaceId: 2, folderId: 14, dryRun: true });
    assert.deepEqual(dryRes, { linked: 0, candidates: 1, folder_ids: [14], dry_run: true });
    assert.equal(/INSERT INTO folder_competitor_items/i.test(drySql.calls[0].sql), false);
    assert.match(drySql.calls[0].sql, /domain_official_user/i);
    assert.equal(/candidate_graph_nodes/i.test(drySql.calls[0].sql), false);

    folderDetailCache.set('ws:2:folder:14', { cached: true });
    const applySql = createMockSql((q) => {
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id, cl\.competitor_id, cl\.username/i.test(q)) {
        return [{ folder_id: 14, workspace_id: 2, competitor_id: 91, username: 'origin_chef', custom_label: 'SERP Auto • Camp 14' }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }];
      return [];
    });
    const applyRes = await linkEligibleCampaignCreatorsToFoldersSql(applySql, { workspaceId: 2, folderId: 14, keywordIds: [33] });
    assert.deepEqual(applyRes, { linked: 1, folder_ids: [14] });
    assert.equal(folderDetailCache.get('ws:2:folder:14'), undefined);
    const selectQ = applySql.calls.find((c) => /SELECT DISTINCT cl\.folder_id, cl\.workspace_id, cl\.competitor_id, cl\.username/i.test(c.sql))?.sql || '';
    const applyQ = applySql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql))?.sql || '';
    assert.match(selectQ, /distinct_surface_pins AS MATERIALIZED[\s\S]*JOIN universal_master_pins ump ON ump\.pin_id = dsp\.pin_id/i);
    assert.match(selectQ, /JOIN competitor_profiles cp ON cp\.username = ph\.username/i);
    assert.match(selectQ, /domain_official_user/i);
    assert.equal(/candidate_graph_nodes/i.test(selectQ), false);
    assert.match(applyQ, /jsonb_to_recordset/i);
    assert.match(applyQ, /ORDER BY cl\.username ASC, cl\.folder_id ASC[\s\S]*ON CONFLICT \(folder_id, competitor_id\) DO NOTHING/i);
    assert.equal(/candidate_graph_nodes/i.test(applyQ), false);

    // Stage 4 linkSpecificCreatorsToEligibleFoldersSql (unified 5x4 SSOT, 0 CGN)
    const s4LinkSql = createMockSql((q) => {
      if (/SELECT DISTINCT ef\.workspace_id/i.test(q)) return [{ workspace_id: 2 }];
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ id: 1 }];
      return [];
    });
    const s4Count = await linkSpecificCreatorsToEligibleFoldersSql(s4LinkSql, [{ competitor_id: 77, username: '@Origin_Chef' }]);
    assert.equal(s4Count, 1);
    const s4Call = s4LinkSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    const s4Q = s4Call?.sql || '';
    assert.match(s4Q, /WITH incoming AS MATERIALIZED[\s\S]*distinct_surface_pins AS MATERIALIZED[\s\S]*JOIN universal_master_pins ump ON ump\.pin_id = dsp\.pin_id/i);
    assert.match(s4Q, /ump\.creator_username[\s\S]*ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*domain_official_user/i);
    assert.match(s4Q, /ksp\.is_displaced = TRUE/i);
    assert.match(s4Q, /workspace_newborn_pins wnp/i);
    assert.match(s4Q, /campaign_tracked_pins ctp/i);
    assert.match(s4Q, /ORDER BY cl\.username ASC, cl\.folder_id ASC/i);
    assert.equal(/candidate_graph_nodes/i.test(s4Q), false);
    assert.deepEqual(unwrapJsonb(s4Call.values[0]), [{ competitor_id: 77, username: 'origin_chef' }]);
    assert.equal(await linkSpecificCreatorsToEligibleFoldersSql(s4LinkSql, []), 0);
  });

  it('wires unified 5x4 SSOT into Stage 4 discovery, probeCreatorsDue, orphan retention & Stage 1 consolidate ordering', async () => {
    // 1. Stage 4 discovery
    const dueSql = createMockSql(() => [{ username: 'pinner_two' }]);
    await collectDueCreatorMetricsUsernames(dueSql, { workspaceId: 2, folderId: 14 });
    await loadDueCreatorMetricsTargets(dueSql, { workspaceId: 2 });
    for (const c of dueSql.calls) {
      assert.match(c.sql, /^[\s]*WITH\s+raw_handles/i);
      assert.match(c.sql, /JOIN universal_master_pins ump ON ump\.pin_id = dp\.pin_id/i);
      assert.match(c.sql, /ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*domain_official_user/i);
      assert.match(c.sql, /workspace_dismissed_creators/i);
      assert.equal(/candidate_graph_nodes/i.test(c.sql), false);
    }

    // 2. Due-creator probe (WS2 & folder-scoped)
    const probeSql = createMockSql(() => [{ has_due: true }]);
    const pRes = await probeCreatorsDue(probeSql, { workspaceId: 2, folderId: 14 });
    assert.equal(pRes.has_due, true);
    const pq = probeSql.calls.find((c) => /folder_competitor_items/i.test(c.sql))?.sql || '';
    assert.match(pq, /JOIN universal_master_pins ump ON ump\.pin_id = dp\.pin_id/i);
    assert.match(pq, /ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*domain_official_user/i);
    assert.match(pq, /campaign_tracked_pins ctp[\s\S]*'related'/i);
    assert.match(pq, /workspace_dismissed_creators/i);
    assert.equal(/candidate_graph_nodes/i.test(pq), false);

    // 3. Symmetric orphan retention (fast pre-check -> forward CTE, zero correlated UMP seq scan, WS1 === WSN)
    const reapSql = createMockSql((q) => (
      /FROM competitor_profiles cp/i.test(q) && /NOT EXISTS/i.test(q) && !/active_surface_handles/i.test(q)
        ? [{ id: 12 }, { id: 55 }]
        : []
    ));
    await reapOrphanedCreatorsAfterUnlink(reapSql, [55, 12], 2);
    const lockIdx = reapSql.calls.findIndex((c) => /ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i.test(c.sql));
    const checkIdx = reapSql.calls.findIndex((c) => /active_surface_handles AS MATERIALIZED/i.test(c.sql));
    assert.ok(lockIdx >= 0 && checkIdx > lockIdx, 'Must lock ORDER BY cp.username ASC FOR UPDATE before forward 5x4 retention check');
    const rq = reapSql.calls[checkIdx].sql;
    assert.match(rq, /JOIN universal_master_pins ump ON ump\.pin_id = dp\.pin_id/i);
    assert.match(rq, /ump\.creator_username[\s\S]*ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*domain_official_user/i);
    assert.match(rq, /workspace_dismissed_creators/i);
    assert.match(rq, /NOT EXISTS \(SELECT 1 FROM active_surface_handles ash WHERE ash\.username = cp\.username\)/i);
    assert.equal(/candidate_graph_nodes/i.test(rq), false);

    // 4. Stage 1 consolidate executes Page-1 Newborn catch BEFORE creator auto-linking
    const consSql = createMockSql((q) => {
      if (/SELECT id, name, description/i.test(q)) return [{ id: 14, name: 'Camp 14', description: '', workspace_id: 2 }];
      if (/COUNT\(DISTINCT ksp\.pin_id\)::int as pin_count/i.test(q)) return [{ id: 33, keyword: 'linen', category: 'Home', pin_count: 5 }];
      if (/AS total_unique_pins/i.test(q)) return [{ total_unique_pins: 5, active_pins: 5, displaced_vault: 0, tracked_only_pins: 0, dead_pins: 0, total_catalog_saves: 100 }];
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id, cl\.competitor_id, cl\.username/i.test(q)) {
        return [{ folder_id: 14, workspace_id: 2, competitor_id: 91, username: 'linen_brand', custom_label: 'SERP Auto • Camp 14' }];
      }
      return [];
    });
    await runKeywordFleetConsolidate({ sql: consSql, env: { MODE: 'folder_pin_partition', FOLDER_ID: '14', WORKSPACE_ID: '2' } });
    const nbIdx = consSql.calls.findIndex((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
    const linkIdx = consSql.calls.findIndex((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.ok(nbIdx >= 0 && linkIdx > nbIdx, 'Stage 1 consolidate must stage Page-1 Newborn pins before auto-linking creators');
  });
});

describe('197.3 Stage 4 Cache Invalidation Workflow Scope', () => {
  it('includes "folders" in .github/workflows/creator-profile-metrics.yml finalize-and-notify scopes', async () => {
    const yml = await loadWorkflowText('creator-profile-metrics.yml');
    const notifySection = yml.slice(yml.indexOf('finalize-and-notify:'));
    assert.match(notifySection, /scopes:\s*'\["creators",\s*"watchlist",\s*"pins",\s*"folders",\s*"pulse"\]'/);
  });
});

describe('197.4 Safe, Idempotent Zero-Crawl Backfill & Ghost-Cleanup CLI', () => {
  it('parses CLI flags fail-safe (dry-run default, --dry-run overrides --apply) and supports WS1/WS2/all scopes', () => {
    assert.deepEqual(parseBackfillCliArgsForTest([], {}), {
      dryRun: true, apply: false, workspaceId: null, folderId: null, skipBackfill: false, skipCleanup: false, inspectFolder: false
    });
    assert.deepEqual(parseBackfillCliArgsForTest(['--apply', '--workspace-id=2', '--folder-id=14'], {}), {
      dryRun: false, apply: true, workspaceId: 2, folderId: 14, skipBackfill: false, skipCleanup: false, inspectFolder: false
    });
    assert.equal(parseBackfillCliArgsForTest(['--apply', '--dry-run'], {}).dryRun, true, '--dry-run must win fail-safe');
    assert.equal(parseBackfillCliArgsForTest(['--skip-backfill', '--inspect-folder'], {}).skipBackfill, true);
  });

  it('previews and atomically applies backfill -> ghost cleanup -> symmetric orphan reap while preserving manual, full_sweep & watchlisted links', async () => {
    // 1. Dry-run: 0 INSERT/DELETE writes + inspectFolder support
    const drySql = createMockSql((q) => {
      if (/FROM candidate_handles ch/i.test(q)) return [{ username: 'origin_alpha' }, { username: 'pinner_beta' }];
      if (/FROM candidate_links cl/i.test(q)) return [{ folder_id: 14, workspace_id: 2, competitor_id: 501 }];
      if (/FROM ghost_rows g/i.test(q)) return [{ fci_id: 88, folder_id: 14, workspace_id: 2, competitor_id: 602, username: 'official_only_ghost' }];
      return [];
    });
    const dryRes = await runBackfillCliForTest(drySql, {
      dryRun: true, apply: false, workspaceId: 2, folderId: 14, skipBackfill: false, skipCleanup: false, inspectFolder: true
    });
    assert.equal(dryRes.dry_run, true);
    assert.equal(dryRes.inspected_handles_count, 2);
    assert.equal(dryRes.backfill.candidates, 1);
    assert.equal(dryRes.cleanup.candidates, 1);
    assert.deepEqual(dryRes.cleanup.sample_usernames, ['official_only_ghost']);
    assert.equal(drySql.calls.some((c) => /\b(?:INSERT|DELETE|UPDATE)\b/i.test(c.sql)), false, 'Dry-run must execute 0 write statements');

    // Verify ghost-cleanup SQL safety guards
    const ghostQ = drySql.calls.find((c) => /FROM ghost_rows g/i.test(c.sql))?.sql || '';
    assert.match(ghostQ, /fci\.is_active = TRUE/i);
    assert.match(ghostQ, /fci\.source = 'serp_auto'/i, 'Must preserve manual links');
    assert.match(ghostQ, /fci\.tracking_mode = 'metrics_only'/i, 'Must preserve full_sweep links');
    assert.match(ghostQ, /NOT EXISTS\s*\(\s*SELECT 1 FROM workspace_watchlist ww/i, 'Must preserve Watchlisted creators');
    assert.match(ghostQ, /NOT EXISTS\s*\(\s*SELECT 1 FROM folder_active_handles fah/i);
    assert.match(ghostQ, /domain_official_user/i, 'Ghost cleanup must preserve valid domain_official_user links under unified 5x4 SSOT');
    assert.equal(/candidate_graph_nodes/i.test(ghostQ), false);

    // 2. Apply inside single transaction: Backfill FIRST -> Ghost DELETE SECOND -> Symmetric Orphan Reap THIRD (WS1 & WS2)
    folderDetailCache.set('ws:1:folder:5', { v: 1 });
    folderDetailCache.set('ws:2:folder:14', { v: 2 });
    const applySql = createMockSql((q) => {
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id, cl\.competitor_id, cl\.username/i.test(q)) {
        return [{ folder_id: 5, workspace_id: 1, competitor_id: 501, username: 'backfill_alpha', custom_label: 'SERP Auto • Camp 5' }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 5, workspace_id: 1, competitor_id: 501 }];
      if (/DELETE FROM folder_competitor_items fci/i.test(q)) {
        return [
          { fci_id: 88, folder_id: 5, workspace_id: 1, competitor_id: 602 },
          { fci_id: 89, folder_id: 14, workspace_id: 2, competitor_id: 603 }
        ];
      }
      if (/SELECT cp\.id[\s\S]*FROM competitor_profiles cp/i.test(q) && /NOT EXISTS/i.test(q) && !/active_surface_handles/i.test(q)) {
        return [{ id: 602 }, { id: 603 }];
      }
      if (/active_surface_handles/i.test(q) && /FROM competitor_profiles cp/i.test(q)) {
        return [{ id: 602 }];
      }
      return [];
    });
    const applyRes = await runCampaignCreatorsBackfillAndCleanup(applySql, { dryRun: false });
    assert.equal(applyRes.dry_run, false);
    assert.equal(applyRes.backfill.linked, 1);
    assert.equal(applyRes.cleanup.deleted, 2);
    assert.ok(applyRes.cleanup.orphans_reaped >= 1);
    assert.equal(folderDetailCache.get('ws:1:folder:5'), undefined);
    assert.equal(folderDetailCache.get('ws:2:folder:14'), undefined);

    const insertIdx = applySql.calls.findIndex((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    const deleteIdx = applySql.calls.findIndex((c) => /DELETE FROM folder_competitor_items fci/i.test(c.sql));
    const reapIdx = applySql.calls.findIndex((c) => /DELETE FROM competitor_profiles WHERE id = ANY/i.test(c.sql));
    assert.ok(insertIdx >= 0 && deleteIdx > insertIdx && reapIdx > deleteIdx, 'Apply must run Backfill -> Ghost Cleanup -> Orphan Reap inside tx');
    assert.ok(applySql.calls.every((c) => c.inTx === true), 'All apply queries must execute atomically inside runInTx');

    // 3. Direct helper edge cases (idempotent 0-row second pass + inspectFolder empty guard)
    const noopSql = createMockSql(() => []);
    const noopRes = await cleanupGhostAutoLinkedCreatorsSqlForTest(noopSql, { workspaceId: 2, dryRun: false });
    assert.deepEqual([noopRes.deleted, noopRes.orphans_reaped], [0, 0]);
    assert.deepEqual(await inspectFolderFiveSurfaceHandlesForTest(noopSql, { workspaceId: 2, folderId: null }), []);
  });
});

describe('197.5 Stage 4 & Profile Sync delta_reach_3d / delta_views_3d SSOT', () => {
  it('computes 3d deltas from recorded_date <= today - 3 days with 10M+ ceiling suppression and persists across all SQL writers', async () => {
    // 1. Batch baseline loader: 1 snapshot scan, d_3d = date - 3, baseline_3d returned
    const histSql = createMockSql(() => [
      {
        competitor_id: 21,
        prior_24h: { monthly_reach: 120_000, profile_views: 240_000 },
        baseline_3d: { monthly_reach: 100_000, profile_views: 210_000 },
        baseline_7d: { monthly_reach: 80_000, profile_views: 190_000 }
      }
    ]);
    const histMap = await loadCreatorHistoryBaselinesBatch(histSql, [21]);
    assert.equal((histSql.calls[0].sql.match(/FROM\s+competitor_history_snapshots\b/gi) || []).length, 1);
    assert.match(histSql.calls[0].sql, /\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 3/i);
    assert.equal(/FILTER\s*\(WHERE\s+p\.is_b3d\)\)\[1\]\s*AS\s+baseline_3d/i.test(histSql.calls[0].sql), true, 'baseline_3d must NOT fall back to earliest <3d snapshot');
    assert.deepEqual(histMap.get(21).baseline3d, { monthly_reach: 100_000, profile_views: 210_000 });

    // 2. Record builder & profile-sync helper: normal, uncapped >10M, 10M+ ceiling sentinel, and null baseline
    const baseAcc = { id: 21, username: 'chef_three_day', monthly_reach: 120_000, profile_views: 240_000, total_pins: 100, total_boards: 10 };
    const normalRes = { ok: true, monthly_reach: 150_000, profile_views: 300_000, total_pins: 105, total_boards: 10 };
    const built = buildCreatorProfileMetricRecord(baseAcc, normalRes, histMap.get(21), { mode: 'metrics' });
    assert.deepEqual([built.record.delta_reach_24h, built.record.delta_reach_3d, built.record.reach_delta_7d], [30_000, 50_000, 70_000]);
    assert.deepEqual([built.record.delta_views_24h, built.record.delta_views_3d, built.record.views_delta_7d], [60_000, 90_000, 110_000]);
    assert.equal(built.record.snap_meta.delta_reach_3d, 50_000);
    assert.equal(built.record.snap_meta.delta_views_3d, 90_000);

    // 10,000,001 / 10,000,000 ceiling suppression on both incoming & 3d baseline
    const clampedBuilt = buildCreatorProfileMetricRecord(
      { username: 'mega_clamped', monthly_reach: 14_000_000, profile_views: 16_000_000 },
      { ok: true, monthly_reach: 10_000_000, profile_views: 10_000_001 },
      { prior24h: { monthly_reach: 13_000_000, profile_views: 15_000_000 }, baseline3d: { monthly_reach: 12_000_000, profile_views: 14_000_000 } }
    );
    assert.equal(clampedBuilt.ceilingSuppressed, true);
    assert.deepEqual([clampedBuilt.record.delta_reach_3d, clampedBuilt.record.delta_views_3d], [0, 0]);

    const uncappedMetrics = computeCompetitorProfileMetrics({
      res: { monthly_reach: 15_000_000, profile_views: 20_000_000 },
      rawReach: 15_000_000,
      rawViews: 20_000_000,
      existingProfile: { monthly_reach: 14_000_000, profile_views: 19_000_000 },
      cleanUsername: 'mega_uncapped',
      prior24h: { monthly_reach: 14_500_000, profile_views: 19_500_000 },
      baseline3d: { monthly_reach: 13_200_000, profile_views: 18_100_000 },
      baseline7d: { monthly_reach: 10_000_001, profile_views: 17_000_000 }
    });
    assert.deepEqual([uncappedMetrics.deltaReach3d, uncappedMetrics.deltaViews3d, uncappedMetrics.reachDelta7d], [1_800_000, 1_900_000, 0]);

    const noBaseBuilt = buildCreatorProfileMetricRecord(baseAcc, normalRes, {}, { mode: 'metrics' });
    assert.deepEqual([noBaseBuilt.record.delta_reach_3d, noBaseBuilt.record.delta_views_3d], [null, null], 'Un-baselined <3d creator must emit null (not 0)');
    assert.deepEqual([noBaseBuilt.record.snap_meta.delta_reach_3d, noBaseBuilt.record.snap_meta.delta_views_3d], [null, null]);

    const noBaseSyncMetrics = computeCompetitorProfileMetrics({
      res: normalRes, rawReach: 150_000, rawViews: 300_000, existingProfile: baseAcc,
      cleanUsername: 'chef_new', prior24h: null, baseline3d: null, baseline7d: null
    });
    assert.deepEqual([noBaseSyncMetrics.deltaReach3d, noBaseSyncMetrics.deltaViews3d], [null, null]);

    // 3. Stage 4 batch upsert & Phase 1A flush persist delta_reach_3d & delta_views_3d with HOT guard
    const upsertSql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q) ? [{ id: 21, username: 'chef_three_day', monthly_reach: 150_000, profile_views: 300_000, profile_status: 'active' }] : []));
    await upsertCreatorProfileMetricsBatch(upsertSql, [built.record]);
    const upsQ = upsertSql.calls[0].sql;
    assert.match(upsQ, /delta_reach_3d bigint[\s\S]*delta_views_3d bigint/i);
    assert.match(upsQ, /delta_reach_3d = CASE WHEN EXCLUDED\.monthly_reach IN[\s\S]*delta_views_3d = CASE WHEN EXCLUDED\.profile_views IN/i);
    assert.match(upsQ, /IS DISTINCT FROM competitor_profiles\.delta_reach_3d[\s\S]*IS DISTINCT FROM competitor_profiles\.delta_views_3d/i);

    const flushSql = createMockSql(() => [{ id: 21 }]);
    await flushCreatorProfilesChunk(flushSql, [{ competitor_id: 21, ...built.record }]);
    assert.match(flushSql.calls[0].sql, /delta_reach_3d = CASE WHEN u\.monthly_reach IN[\s\S]*delta_views_3d = CASE WHEN u\.profile_views IN/i);
    assert.match(flushSql.calls[0].sql, /cp\.delta_reach_3d[\s\S]*cp\.delta_views_3d/i);

    // 4. Single-creator sync stack: loadCompetitorHistoryBaselines + upsertTracked + upsertSynced + persistArtifacts + syncCompetitorProfile
    const singleHistSql = createMockSql(() => [{ prior_24h: { monthly_reach: 120_000, profile_views: 240_000 }, baseline_3d: { monthly_reach: 100_000, profile_views: 210_000 }, baseline_7d: { monthly_reach: 80_000, profile_views: 190_000 } }]);
    const singleHist = await loadCompetitorHistoryBaselines(singleHistSql, 21);
    assert.match(singleHistSql.calls[0].sql, /INTERVAL '3 days'/i);
    assert.equal(/COALESCE\s*\(\s*\(SELECT\s+row_to_json\(b3d\)/i.test(singleHistSql.calls[0].sql), false, 'single baseline_3d must NOT fall back to earliest <3d snapshot');
    assert.deepEqual(singleHist.baseline3d, { monthly_reach: 100_000, profile_views: 210_000 });

    const trackUpsertSql = createMockSql(() => [{ id: 21, username: 'chef_three_day' }]);
    await upsertTrackedCompetitorProfileSql(trackUpsertSql, {
      cleanUsername: 'chef_three_day', insertDisplayName: 'Chef', explicitDisplayName: '',
      boundReach: 10_000_001, boundViews: 10_000_001, hasSyncedTelemetry: true,
      insertMetaPayload: {}, metaPatch: {}, forceTrackRefresh: false
    });
    assert.match(trackUpsertSql.calls[0].sql, /delta_reach_3d = CASE[\s\S]*delta_views_3d = CASE/i);

    const syncUpsertSql = createMockSql(() => [{ id: 21, username: 'chef_three_day', delta_reach_3d: 50_000, delta_views_3d: 90_000 }]);
    await upsertSyncedCompetitorProfileSql(syncUpsertSql, {
      cleanUsername: 'chef_three_day', displayName: 'Chef', avatarUrl: null, decodedBio: null, decodedWebsite: null,
      monthlyReach: 150_000, deltaReach24h: 30_000, deltaReach3d: 50_000, reachDelta7d: 70_000,
      profileViews: 300_000, deltaViews24h: 60_000, deltaViews3d: 90_000, viewsDelta7d: 110_000,
      totalPins: 105, deltaPins24h: 5, pinsDelta7d: 15, totalBoards: 10, deltaBoards24h: 0, boardsDelta7d: 1,
      followers: 5000, following: 100, metaUpdate: {}, forceRefresh: false
    });
    assert.match(syncUpsertSql.calls[0].sql, /delta_reach_3d, reach_delta_7d[\s\S]*delta_views_3d, views_delta_7d/i);
    assert.match(syncUpsertSql.calls[0].sql, /IS DISTINCT FROM competitor_profiles\.delta_reach_3d[\s\S]*IS DISTINCT FROM competitor_profiles\.delta_views_3d/i);

    const persistSql = createMockSql(() => []);
    await persistCompetitorSyncArtifacts(persistSql, {
      updated: { id: 21, monthly_reach: 150_000, profile_views: 300_000 },
      isPulseOnly: true,
      deltas: { deltaReach24h: 30_000, deltaReach3d: 50_000, reachDelta7d: 70_000, deltaViews24h: 60_000, deltaViews3d: 90_000, viewsDelta7d: 110_000 }
    });
    const snapPayload = unwrapJsonb(persistSql.calls[0].values.find((v) => Array.isArray(unwrapJsonb(v))));
    assert.equal(snapPayload[0].snap_meta.delta_reach_3d, 50_000);
    assert.equal(snapPayload[0].snap_meta.delta_views_3d, 90_000);

    const fullSyncSql = createMockSql((q) => {
      if (/FROM competitor_profiles\s+WHERE username/i.test(q)) return [{ id: 21, username: 'chef_three_day', monthly_reach: 120_000, profile_views: 240_000, profile_status: 'active', metadata: {} }];
      if (/FROM competitor_history_snapshots/i.test(q)) return [{ prior_24h: { monthly_reach: 120_000, profile_views: 240_000 }, baseline_3d: { monthly_reach: 100_000, profile_views: 210_000 }, baseline_7d: { monthly_reach: 80_000, profile_views: 190_000 } }];
      if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 21, username: 'chef_three_day', monthly_reach: 150_000, profile_views: 300_000, delta_reach_3d: 50_000, delta_views_3d: 90_000 }];
      return [];
    });
    const synced = await syncCompetitorProfile(fullSyncSql, 'chef_three_day', '', {
      pulseOnly: true,
      skipBoardsMetadata: true,
      fetchUserResource: async () => ({ ok: true, account_type: 'business', monthly_reach: 150_000, profile_views: 300_000, total_pins: 105, total_boards: 10 })
    });
    assert.equal(synced.delta_reach_3d, 50_000);
    assert.equal(synced.delta_views_3d, 90_000);
  });
});
