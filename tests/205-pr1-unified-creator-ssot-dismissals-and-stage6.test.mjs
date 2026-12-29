/**
 * tests/205-pr1-unified-creator-ssot-dismissals-and-stage6.test.mjs
 *
 * PR-1 Comprehensive Offline Behavioral & SQL-Contract Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. Migration `010_workspace_dismissed_creators.sql` hygiene, parity, constraints & double-replay.
 *  2. Pillar A (Option 1A+ 5x4 SSOT): `domain_official_user`-only `(FALSE, FALSE, TRUE)`, `domain_owner`
 *     role, `Site Owner` UI pill, pure `Origin`/`Saved By`, header counter & backfill/ghost parity.
 *  3. Pillar B (Option 2B Relational Dismissals & `WS1 === WSN`): SQL builders, tx ordering (dismiss
 *     BEFORE reap), folder vs global delete semantics, re-tracking clearance & `workspace_keywords` guard.
 *  4. Pillar C (Deadlock-Free `ORDER BY username ASC` Locking & Stage 6 Periodic Orphan Sweep):
 *     uniform lock order, `sweepOrphanedCreatorsBatch` dryRun/live `SKIP LOCKED` + 34-table `ANALYZE`.
 *  5. Pillar D (Class A 30d Ephemeral Pruning): `retention_enabled = FALSE` untouched, 0 new `/settings`
 *     toggles, unconditional 30d `kspp`/`ksgu` pruning with 0 history deletes & 0 Class B double-delete.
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
  buildActiveNonDismissedDiscoveryHandlesSql,
  buildFolderFiveSurfaceCreatorHandlesSql
} from '../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import {
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import {
  buildFolderPinVelocityAndAggCtesSql
} from '../src/modules/keywords/folders-creators-sql.mjs';
import {
  formatDiscoveredCreatorRow,
  filterRawDiscoveredCreatorRows
} from '../src/modules/keywords/folders-creators-format.mjs';
import {
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderCreatorsWithDiscovery
} from '../src/modules/keywords/folders-creators.mjs';
import { buildCompetitorSurfaceRoleCtesSql } from '../src/modules/creators/competitors-crud-helpers.mjs';
import { deleteCompetitor, enrollCreatorWorkspaceLink } from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import { markCompetitorRemoved404, pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { stampCreatorProfileAttemptedBatch } from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-profile-flush.mjs';
import { assertFullSweepOrUpgrade } from '../src/routes/creators-dispatch-helpers.mjs';
import { upsertWatchlistItem } from '../src/modules/workspaces/watchlist-service.mjs';
import {
  buildFolderNotDismissedCreatorSql,
  buildTupleNotDismissedCreatorSql,
  dismissCreatorInWorkspace,
  dismissCreatorInFolder,
  clearCreatorDismissal
} from '../src/modules/workspaces/creator-dismissals-sql.mjs';
import {
  reapOrphanedCreatorsAfterUnlink,
  sweepOrphanedCreatorsBatch
} from '../src/modules/workspaces/creator-orphan-reaper.mjs';
import { markExistingCreatorsPersonalChurn } from '../scripts/lib/creator-profile-metrics-links.mjs';
import { cleanupGhostAutoLinkedCreatorsSqlForTest } from '../scripts/lib/creator-profile-metrics-backfill.mjs';
import {
  EPHEMERAL_SERP_RETENTION_DAYS,
  deleteDisplacedGuestUnresolvedBatch,
  deleteInactivePromotedPinsBatch
} from '../src/modules/system/retention-pruner-class-a-queries.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import {
  HOT_ANALYZE_TABLE_GROUPS,
  HOT_ANALYZE_TABLES,
  runMaintenanceRetention
} from '../scripts/maintenance-retention.mjs';
import { renderCreatorsLedgerView } from '../src/ui/dashboard/creators-ledger-view.mjs';
import { FOLDER_CREATORS_200_SCHEMA } from '../src/routes/schemas/folders-newborn-schemas.mjs';
import {
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  loadMigrationBytes,
  TWO_WORKSPACES_FIXTURE
} from './helpers/mock-harness.mjs';

describe('205.1 Migration 010_workspace_dismissed_creators.sql Hygiene, Parity & Double-Replay', () => {
  it('enforces LF-only, 0 BOM, 10 canonical migrations, PG16 NULLS NOT DISTINCT DDL, backfill+strip & tx replay', async () => {
    const raw = await loadMigrationBytes('010_workspace_dismissed_creators.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '010 must be strictly LF-only (0 CR)');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '010 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const files = getMigrationFiles();
    assert.ok(files.length >= 12);
    assert.ok(CANONICAL_V6_MIGRATIONS.length >= 12);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '010'), { version: '010', name: 'workspace_dismissed_creators' });

    const mig010 = files.find((f) => f.version === '010');
    assert.ok(mig010 && mig010.filename === '010_workspace_dismissed_creators.sql');
    const val = validateMigrationContent(mig010, text);
    assert.deepEqual([val.valid, val.hasConcurrently], [true, false]);

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const body = stmts.join('\n');
    for (const tok of [
      'CREATE TABLE IF NOT EXISTS public.workspace_dismissed_creators',
      'UNIQUE NULLS NOT DISTINCT (workspace_id, folder_id, username)',
      'CONSTRAINT fk_wdc_folder_workspace',
      'FOREIGN KEY (folder_id, workspace_id)',
      'ON DELETE CASCADE',
      'CONSTRAINT chk_wdc_username_canon',
      'WITH (fillfactor = 80)',
      'CREATE INDEX IF NOT EXISTS idx_wdc_username_workspace',
      "ws.extraction_targets->'dismissed_creator_handles'",
      "kf.metadata->'dismissed_creators'",
      "extraction_targets - 'dismissed_creator_handles'",
      "metadata - 'dismissed_creators'"
    ]) {
      assert.ok(body.includes(tok), `010 missing required DDL token: ${tok}`);
    }
    assert.equal(/\bCONCURRENTLY\b/i.test(body) || stmts.some((s) => /^(?:BEGIN|COMMIT)\b/i.test(s.trim())), false);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true, `Migration parity failed: ${parity.violations.join('; ')}`);
    assert.ok(parity.migrations.length >= 12);
    assert.equal(parity.migrations.includes('010_workspace_dismissed_creators.sql'), true);

    const txStmts = [];
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('010 must execute inside tx'); },
      begin: async (cb) => cb(Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } }))
    });
    assert.equal((await applyMigration(mockTxSql, mig010)).success, true);
    assert.equal((await applyMigration(mockTxSql, mig010)).success, true);
    assert.equal(txStmts.length, stmts.length * 2, '--force double-replay executes all statements cleanly');
  });
});

describe('205.2 Pillar A — Unified 5x4 Creators SSOT, Role Purity & Site Owner Pill', () => {
  it('projects 4-col LATERAL with pure Origin/Saved By, domain_owner role, Site Owner UI pill & zero CGN', async () => {
    const spy = createMockSql(() => []);
    const lat = buildPinCreatorHandlesLateralSql(spy).text;
    assert.match(lat, /AS h\(raw_username, is_origin_creator, is_saved_by_pinner, is_domain_owner\)/i);
    assert.match(lat, /ump\.domain_official_username,\s*FALSE,\s*FALSE,\s*TRUE\)/i);
    assert.equal(/metadata/i.test(lat), false);

    // Role derivation & filter purity
    const siteOwnerRow = formatDiscoveredCreatorRow({
      username: 'site_owner_biz', pin_count: 3, campaign_pins_count: 3,
      is_origin_creator: false, is_saved_by_pinner: false, is_domain_owner: true, is_linked: true
    }, new Set());
    const originRow = formatDiscoveredCreatorRow({
      username: 'origin_biz', pin_count: 2, campaign_pins_count: 2,
      is_origin_creator: true, is_saved_by_pinner: false, is_domain_owner: true, is_linked: false
    }, new Set());
    const saverRow = formatDiscoveredCreatorRow({
      username: 'saver_biz', pin_count: 2, campaign_pins_count: 2,
      is_origin_creator: false, is_saved_by_pinner: true, is_domain_owner: false, is_linked: false
    }, new Set());
    assert.deepEqual(
      [siteOwnerRow.creator_role, siteOwnerRow.is_origin_creator, siteOwnerRow.is_saved_by_pinner, siteOwnerRow.is_domain_owner],
      ['domain_owner', false, false, true]
    );
    assert.equal(originRow.creator_role, 'origin');
    assert.equal(saverRow.creator_role, 'saved_by');

    const rows = [siteOwnerRow, originRow, saverRow];
    assert.deepEqual(filterRawDiscoveredCreatorRows(rows, { effSurface: 'active_serp', effRole: 'all' }).map((r) => r.username), ['site_owner_biz', 'origin_biz', 'saver_biz']);
    assert.deepEqual(filterRawDiscoveredCreatorRows(rows, { effSurface: 'active_serp', effRole: 'origin' }).map((r) => r.username), ['origin_biz']);
    assert.deepEqual(filterRawDiscoveredCreatorRows(rows, { effSurface: 'active_serp', effRole: 'saved_by' }).map((r) => r.username), ['saver_biz']);

    // UI Site Owner pill & response schema contract
    const html = renderCreatorsLedgerView({ safeFolderId: '12' });
    assert.match(html, /x-if="\(scopedFolderId \|\| folderFilter\) && c\.is_domain_owner"[\s\S]*>Site Owner</);
    assert.ok(FOLDER_CREATORS_200_SCHEMA.properties.creators.items.properties.is_domain_owner);
    assert.ok(FOLDER_CREATORS_200_SCHEMA.properties.creators.items.properties.creator_role);

    // Every 5x4 consumer includes domain_official_user; background SSOT/auto-link/cleanup strictly exclude candidate_graph_nodes
    const campCte = buildFolderPinVelocityAndAggCtesSql(spy, 12, 2, { surface: 'all', includeVelocity: false }).text;
    const globCte = buildCompetitorSurfaceRoleCtesSql(spy, { wid: 2, fid: 12, surface: 'newborn', role: 'all' }).cteSql.text;
    const folderCand = buildFolderFiveSurfaceCreatorHandlesSql(spy, { workspaceId: 2, folderId: 12 }).text;
    for (const [name, q] of [['campCte', campCte], ['globCte', globCte], ['folderCand', folderCand]]) {
      assert.match(q, /domain_official_user/i, `${name} must include domain_official_user`);
    }
    assert.equal(/candidate_graph_nodes/i.test(folderCand), false, 'folderCand must strictly exclude candidate_graph_nodes');

    const dryAuto = createMockSql(() => []);
    await linkEligibleCampaignCreatorsToFoldersSql(dryAuto, { workspaceId: 2, folderId: 12, dryRun: true });
    assert.match(dryAuto.calls[0].sql, /domain_official_user/i);
    assert.equal(/candidate_graph_nodes/i.test(dryAuto.calls[0].sql), false);

    const ghostSql = createMockSql(() => []);
    await cleanupGhostAutoLinkedCreatorsSqlForTest(ghostSql, { workspaceId: 2, folderId: 12, dryRun: true });
    assert.match(ghostSql.calls[0].sql, /domain_official_user/i, 'Ghost cleanup must preserve valid domain_official_user links');
    assert.equal(/candidate_graph_nodes/i.test(ghostSql.calls[0].sql), false);
  });
});

describe('205.3 Pillar B — Relational Dismissals, Tx Ordering & Re-Tracking Clearance', () => {
  it('validates relational SQL builders, dismiss-before-reap tx order, folder vs global deletes, re-track clearance & workspace_keywords guard', async () => {
    const spy = createMockSql(() => []);
    const wsOnly = buildFolderNotDismissedCreatorSql(spy, { workspaceId: 2, usernameExpr: 'cp.username' });
    assert.match(wsOnly.text, /NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc WHERE wdc\.workspace_id = \$1 AND wdc\.username = cp\.username AND wdc\.folder_id IS NULL\)/i);
    assert.deepEqual(wsOnly.values, [2]);

    const folderScoped = buildFolderNotDismissedCreatorSql(spy, { workspaceId: 2, folderId: 14, usernameExpr: 'cc.username' });
    assert.match(folderScoped.text, /wdc\.folder_id IS NULL OR wdc\.folder_id = \$2\)/i);
    assert.deepEqual(folderScoped.values, [2, 14]);

    const tupleAnti = buildTupleNotDismissedCreatorSql(spy, {
      workspaceIdExpr: 'dp.workspace_id', folderIdExpr: 'dp.folder_id', usernameExpr: 'h_norm.username'
    });
    assert.match(tupleAnti.text, /wdc\.folder_id IS NULL OR \(dp\.folder_id IS NOT NULL AND wdc\.folder_id = dp\.folder_id\)/i);

    assert.throws(() => buildFolderNotDismissedCreatorSql(spy, { workspaceId: 2, usernameExpr: 'cp.username; DROP TABLE x' }), TypeError);
    assert.equal(await dismissCreatorInWorkspace(spy, 2, ''), false);
    assert.equal(await dismissCreatorInFolder(spy, 2, 0, 'brand'), false);
    assert.equal(await clearCreatorDismissal(spy, 2, 'a'.repeat(129)), false);

    // Per-workspace/per-folder dismissal anti-join runs BEFORE SELECT DISTINCT and blocks foldered workspace_keywords bleed
    const discSqlText = buildActiveNonDismissedDiscoveryHandlesSql(spy, { workspaceId: null, folderId: null }).text;
    assert.ok(discSqlText.indexOf('SELECT DISTINCT h_norm.username') < discSqlText.indexOf('workspace_dismissed_creators'));
    assert.match(discSqlText, /FROM workspace_keywords wk[\s\S]*NOT EXISTS \([\s\S]*FROM keyword_folder_items kfi_u/i);

    // Global DELETE /api/creators writes (ws, NULL, handle) INSIDE tx BEFORE reaping
    const makeDelSql = (hasRemainingFolder) => createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH target AS/i.test(q)) return [{ id: 88, username: 'solo_brand', owned: true, other_workspace_count: 0, has_full_sweep: false }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 88, username: 'solo_brand' }];
      if (/AS has_active_folder[\s\S]*AS has_watchlist/i.test(q)) return [{ has_active_folder: hasRemainingFolder, has_watchlist: false }];
      if (/FROM competitor_profiles cp/i.test(q) && /NOT EXISTS/i.test(q)) return [{ id: 88 }];
      return [];
    });

    const globalDelSql = makeDelSql(false);
    const delRes = await deleteCompetitor(globalDelSql, 88, { workspaceId: 2 });
    assert.equal(delRes.purged, true);
    const insWsIdx = globalDelSql.calls.findIndex((c) => /INSERT INTO workspace_dismissed_creators[\s\S]*NULL/i.test(c.sql));
    const reapLockIdx = globalDelSql.calls.findIndex((c) => /ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i.test(c.sql));
    assert.ok(insWsIdx >= 0 && reapLockIdx > insWsIdx, 'Global delete must insert (ws, NULL, handle) inside tx BEFORE reaping');
    assert.equal(globalDelSql.calls[insWsIdx].inTx, true);

    // Folder-scoped delete with 1 remaining active folder writes ONLY (ws, fid, handle)
    const folderKeepSql = makeDelSql(true);
    await deleteCompetitor(folderKeepSql, 88, { workspaceId: 2, folderId: 10 });
    const wdcKeepCalls = folderKeepSql.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    assert.equal(wdcKeepCalls.length, 1);
    assert.deepEqual(wdcKeepCalls[0].values, [2, 10, 'solo_brand']);

    // P0-1: Folder-scoped delete with 0 remaining active folders writes strictly (ws, fid, handle) (0 NULL global row) BEFORE reaping
    const folderLastSql = makeDelSql(false);
    await deleteCompetitor(folderLastSql, 88, { workspaceId: 2, folderId: 10 });
    const wdcLastCalls = folderLastSql.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    assert.equal(wdcLastCalls.length, 1);
    assert.deepEqual(wdcLastCalls.map((c) => c.values), [[2, 10, 'solo_brand']]);
    const lastDismissIdx = folderLastSql.calls.findLastIndex((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    const lastReapIdx = folderLastSql.calls.findIndex((c) => /ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i.test(c.sql));
    assert.ok(lastReapIdx > lastDismissIdx, 'Folder delete must persist folder dismissal BEFORE reaping');

    // Explicit re-tracking clears matching dismissal rows inside tx across all 3 enrollment entrypoints
    const linkSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp 10', metadata: {} }];
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 10, competitor_id: 88, is_active: true }];
      if (/SELECT username FROM competitor_profiles/i.test(q)) return [{ username: 'solo_brand' }];
      return [];
    });
    await linkCreatorToFolder(linkSql, 10, 88, { workspaceId: 2 });
    const linkClr = linkSql.calls.find((c) => /DELETE FROM workspace_dismissed_creators/i.test(c.sql));
    assert.ok(linkClr && linkClr.inTx && /folder_id IS NULL OR folder_id =/i.test(linkClr.sql));

    const enrollSql = createMockSql(() => [{ id: 1 }]);
    await enrollCreatorWorkspaceLink(enrollSql, { workspaceId: 2, folderId: 10, competitorId: 88, username: 'solo_brand', addToWatchlist: false });
    const enrollClr = enrollSql.calls.find((c) => /DELETE FROM workspace_dismissed_creators/i.test(c.sql));
    assert.ok(enrollClr && enrollClr.inTx && /folder_id IS NULL OR folder_id =/i.test(enrollClr.sql));

    const wlSql = createMockSql((q) => (/INSERT INTO workspace_watchlist/i.test(q) ? [{ id: 5, workspace_id: 2, entity_type: 'creator', entity_key: 'solo_brand', sweep_mode: 'metrics_only', is_paused: false }] : []));
    await upsertWatchlistItem(wlSql, { workspaceId: 2, entityType: 'creator', entityKey: 'solo_brand' });
    const wlClr = wlSql.calls.find((c) => /DELETE FROM workspace_dismissed_creators/i.test(c.sql));
    assert.ok(wlClr && wlClr.inTx && /folder_id IS NULL/i.test(wlClr.sql));

    // P2-B2: Folder-scoped delete/unlink while creator is still watchlisted writes ONLY (ws, fid, handle) and skips global dismissal
    const folderWlSql = createMockSql((q) => {
      if (/WITH target AS/i.test(q)) return [{ id: 88, username: 'wl_brand', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 88, username: 'wl_brand' }];
      if (/AS has_active_folder[\s\S]*AS has_watchlist/i.test(q)) return [{ has_active_folder: false, has_watchlist: true }];
      return [];
    });
    await deleteCompetitor(folderWlSql, 88, { workspaceId: 2, folderId: 10 });
    const wdcWlCalls = folderWlSql.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    assert.deepEqual(wdcWlCalls.map((c) => c.values), [[2, 10, 'wl_brand']], 'P2-B2: Watchlisted creator must NOT get global (ws, NULL) dismissal on last-folder unlink');

    // P2-B1: POST /api/folders/10/creators { competitor_id, tracked: false } on an UNLINKED creator persists folder dismissal (0 silent no-op)
    const unlinkedPostSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp 10', metadata: {} }];
      if (/WITH target AS/i.test(q)) return [{ id: 88, username: 'unlinked_wl_brand', owned: true, other_workspace_count: 0, has_full_sweep: false }];
      if (/FROM folder_competitor_items/i.test(q)) return [];
      if (/SELECT username FROM competitor_profiles/i.test(q)) return [{ username: 'unlinked_wl_brand' }];
      return [];
    });
    const postApp = makeTestApp({ sql: unlinkedPostSql });
    try {
      const pRes = await postApp.inject({
        method: 'POST', url: '/api/folders/10/creators', headers: makeWsHeaders(2),
        payload: { competitor_id: 88, tracked: false }
      });
      assert.equal(pRes.statusCode, 200, pRes.body);
      const dCalls = unlinkedPostSql.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
      assert.deepEqual(dCalls.map((c) => c.values), [[2, 10, 'unlinked_wl_brand']], 'P2-B1: id+tracked:false on unlinked creator must persist folder dismissal');
    } finally {
      await postApp.close();
    }

    // P2-C2a: assertFullSweepOrUpgrade with fid===null && !isWatchlisted clears workspace dismissal
    const upgSql = createMockSql(() => []);
    await assertFullSweepOrUpgrade(upgSql, {
      ownedTargets: [{ id: 88, username: 'retracked_brand', hasFullSweep: false, isWatchlisted: false }],
      body: { upgrade_to_full_sweep: true }, workspaceId: 2, crawlMode: 'sharded_boards', dryRun: false
    });
    assert.ok(upgSql.calls.some((c) => /DELETE FROM workspace_dismissed_creators/i.test(c.sql) && /folder_id IS NULL/i.test(c.sql)));

    // Also verify listFolderCreatorsWithDiscovery & unlinkCreatorFromFolder use relational dismissal anti-join
    const discMock = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 10, workspace_id: 2, name: 'Camp 10', metadata: {} }] : []));
    await listFolderCreatorsWithDiscovery(discMock, 10, { workspaceId: 2 });
    assert.ok(discMock.calls.some((c) => /workspace_dismissed_creators/i.test(c.sql)));
    const unlMock = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp 10', metadata: {} }];
      if (/UPDATE folder_competitor_items/i.test(q)) return [{ id: 1, competitor_id: 88 }];
      if (/SELECT username FROM competitor_profiles/i.test(q)) return [{ username: 'solo_brand' }];
      if (/AS has_active_folder/i.test(q)) return [{ has_active_folder: false, has_watchlist: false }];
      return [];
    });
    await unlinkCreatorFromFolder(unlMock, 10, 88, { workspaceId: 2 });
    const unlWdc = unlMock.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    assert.deepEqual(unlWdc.map((c) => c.values), [[2, 10, 'solo_brand']], 'P0-1: unlinkCreatorFromFolder writes strictly folder dismissal (0 NULL global row)');
  });
});

describe('205.4 Pillar C — Deadlock-Free Lock Ordering, Stage 6 Orphan Sweep & 34-Table ANALYZE', () => {
  it('orders competitor_profiles locks uniformly by username ASC, runs SKIP LOCKED sweep with post-lock re-check, and includes workspace_dismissed_creators in ANALYZE', async () => {
    const reapSql = createMockSql(() => []);
    await reapOrphanedCreatorsAfterUnlink(reapSql, [50, 10], 2);
    assert.match(reapSql.calls[0].sql, /ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i);

    const churnSql = createMockSql(() => [{ churned_count: 1, unlinked_count: 0, deactivated_pins_count: 0, paused_watchlist_count: 0 }]);
    await markExistingCreatorsPersonalChurn(churnSql, [50, 10]);
    assert.match(churnSql.calls[0].sql, /ORDER BY username ASC[\s\S]*FOR NO KEY UPDATE/i);

    const s4LinkSql = createMockSql((q) => (/SELECT DISTINCT ef\.workspace_id/i.test(q) ? [{ workspace_id: 2 }] : []));
    await linkSpecificCreatorsToEligibleFoldersSql(s4LinkSql, [{ competitor_id: 10, username: 'alpha' }]);
    const s4Ins = s4LinkSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.ok(s4Ins, 'Expected set-based folder_competitor_items insert');
    assert.match(s4Ins.sql, /ORDER BY cl\.username ASC, cl\.folder_id ASC/i);

    // P1-1: Non-delete update writers lock ORDER BY username ASC FOR NO KEY UPDATE; delete writers keep FOR UPDATE
    const noKeySql = createMockSql(() => []);
    await markCompetitorRemoved404(noKeySql, { competitorIds: [50, 10], httpStatus: 404 });
    await stampCreatorProfileAttemptedBatch(noKeySql, [50, 10]);
    await flushCreatorProfilesChunk(noKeySql, [{ competitor_id: 50, monthly_reach: 1000 }, { competitor_id: 10, monthly_reach: 2000 }]);
    for (const c of noKeySql.calls) {
      assert.match(c.sql, /ORDER BY (?:cp\.)?username ASC[\s\S]*FOR NO KEY UPDATE/i, `Expected username ASC FOR NO KEY UPDATE lock in: ${c.sql.slice(0, 120)}`);
      assert.equal(/ORDER BY (?:cp\.)?id ASC/i.test(c.sql), false, 'Must never lock competitor_profiles by id ASC');
    }
    const delLockSql = createMockSql(() => []);
    await pruneDeadZeroOneCreators(delLockSql, { competitorIds: [50, 10], includeUnsynced: true, deadReason: 'inactive' });
    await pruneDeadZeroOneCreators(delLockSql, { includeUnsynced: true, deadReason: 'inactive' });
    assert.equal(delLockSql.calls.length, 3);
    assert.match(delLockSql.calls[0].sql, /ORDER BY (?:cp\.)?username ASC[\s\S]*FOR NO KEY UPDATE/i, 'Scoped non-delete strike phase must use username ASC FOR NO KEY UPDATE');
    assert.match(delLockSql.calls[1].sql, /ORDER BY (?:cp\.)?username ASC[\s\S]*FOR UPDATE/i, 'Scoped Strike-3 delete phase must acquire username ASC FOR UPDATE upfront');
    assert.match(delLockSql.calls[2].sql, /ORDER BY (?:cp\.)?username ASC[\s\S]*FOR UPDATE/i, 'Unscoped Strike 3+ sweep must use username ASC FOR UPDATE');
    for (const c of delLockSql.calls) assert.equal(/ORDER BY (?:cp\.)?id ASC/i.test(c.sql), false, 'Must never lock competitor_profiles by id ASC');

    // sweepOrphanedCreatorsBatch dryRun: 0 writes, limit+1 hasMore probe
    const drySweepSql = createMockSql(() => [{ id: 30 }, { id: 10 }, { id: 20 }]);
    const dryOut = await sweepOrphanedCreatorsBatch(drySweepSql, { limit: 2, dryRun: true });
    assert.deepEqual(dryOut, { scanned: 2, deleted: 0, orphanIds: [10, 30], hasMore: true });
    assert.equal(drySweepSql.calls.some((c) => /\b(?:DELETE|INSERT|UPDATE|FOR UPDATE)\b/i.test(c.sql)), false);
    assert.match(drySweepSql.calls[0].sql, /ORDER BY cp\.username ASC[\s\S]*LIMIT/i);

    // sweepOrphanedCreatorsBatch live: SKIP LOCKED inside tx + post-lock READ COMMITTED re-check subtracting re-owned ID
    const liveSweepSql = createMockSql((q) => {
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) return [{ id: 11 }, { id: 22 }];
      if (/EXISTS \(SELECT 1 FROM folder_competitor_items/i.test(q)) return [{ id: 22 }];
      return [];
    });
    const liveOut = await sweepOrphanedCreatorsBatch(liveSweepSql, { limit: 200, dryRun: false });
    assert.deepEqual(liveOut, { scanned: 2, deleted: 1, orphanIds: [11], hasMore: false });
    assert.ok(liveSweepSql.calls.every((c) => c.inTx === true), 'Live orphan sweep must execute atomically inside runInTx');
    const recheckCall = liveSweepSql.calls.find((c) => !/FOR UPDATE SKIP LOCKED/i.test(c.sql) && /EXISTS \(SELECT 1 FROM folder_competitor_items/i.test(c.sql));
    assert.ok(recheckCall, 'Expected post-lock READ COMMITTED re-check query');
    assert.match(recheckCall.sql, /OR EXISTS \(SELECT 1 FROM active_surface_handles ash WHERE ash\.username = cp\.username\)/i, 'P2-C2b: post-lock re-check must verify active_surface_handles');
    const delCpCall = liveSweepSql.calls.find((c) => /DELETE FROM competitor_profiles WHERE id = ANY/i.test(c.sql));
    assert.deepEqual(delCpCall.values[0], [11], 'Concurrently re-owned creator #22 must be spared');

    // 34 hot ANALYZE tables including workspace_dismissed_creators
    assert.equal(HOT_ANALYZE_TABLES.length, 34);
    assert.equal(HOT_ANALYZE_TABLE_GROUPS.length, 3);
    assert.equal(HOT_ANALYZE_TABLES.includes('workspace_dismissed_creators'), true);
  });
});

describe('205.5 Pillar D — Class A Unconditional 30d Ephemeral Pruning & Zero History Regression', () => {
  it('keeps retention_enabled=FALSE & 0 new /settings toggles, prunes 30d kspp/ksgu in Class A only, and avoids Class B double-delete', async () => {
    assert.equal(EPHEMERAL_SERP_RETENTION_DAYS, 30);

    // GET /api/workspaces/settings exposes retention_enabled=FALSE and 0 new ephemeral retention toggles
    const settingsSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, retention_enabled: false, retention_days: 95, max_pin_age_days: 30, min_repin_count: 1500, default_serp_top_n: 25, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, pin_graph_rules: {} }];
      }
      return [];
    });
    const app = makeTestApp({ sql: settingsSql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: makeWsHeaders(2) });
      assert.equal(res.statusCode, 200);
      const s = res.json().settings;
      assert.equal(s.retention_enabled, false);
      for (const badKey of ['ephemeral_retention_days', 'promoted_pins_ttl_days', 'guest_unresolved_ttl_days', 'orphan_sweep_enabled']) {
        assert.equal(badKey in s, false, `0 new /settings toggle '${badKey}' may be exposed`);
      }
    } finally {
      await app.close();
    }

    // Class A 30d SQL builders lead with workspaces lateral & sargable predicates
    for (const dryRun of [true, false]) {
      const qSql = createMockSql(() => []);
      await deleteInactivePromotedPinsBatch(qSql, { ttlDays: 30, lim: 500, dryRun });
      await deleteDisplacedGuestUnresolvedBatch(qSql, { ttlDays: 30, lim: 500, dryRun });
      assert.match(qSql.calls[0].sql, /FROM \(SELECT id FROM workspaces ORDER BY id ASC\) w[\s\S]*kspp\.workspace_id = w\.id[\s\S]*kspp\.is_active_latest = FALSE/i);
      assert.match(qSql.calls[1].sql, /FROM \(SELECT id FROM workspaces ORDER BY id ASC\) w[\s\S]*ksgu\.workspace_id = w\.id[\s\S]*ksgu\.is_displaced = TRUE/i);
    }

    // With retention_enabled = FALSE: Class A prunes kspp/ksgu/orphans unconditionally; 0 real-history deletes execute
    const offSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*retention_enabled\s*=\s*TRUE/i.test(q)) return [];
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) return [{ ad_identity_key: 'ad1' }, { ad_identity_key: 'ad2' }];
      if (/DELETE FROM keyword_serp_guest_unresolved/i.test(q)) return [{ image_signature: 'sig1' }];
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) return [{ id: 77 }];
      return [];
    });
    const offRes = await runTelemetryRetentionPruner(offSql, { maxBatchesPerTable: 1, concurrency: 2 });
    assert.deepEqual(
      [offRes.enabled_workspace_count, offRes.classes.class_a.keyword_serp_promoted_pins, offRes.classes.class_a.keyword_serp_guest_unresolved, offRes.classes.class_a.orphaned_creators],
      [0, 2, 1, 1]
    );
    assert.equal('keyword_serp_promoted_pins' in offRes.classes.class_b, false);
    assert.equal('keyword_serp_guest_unresolved' in offRes.classes.class_b, false);
    assert.equal(offRes.classes.class_c.competitor_history_snapshots, 0);
    assert.equal(offSql.calls.some((c) => /DELETE FROM (?:pins_daily_metrics|keyword_serp_daily_history|keyword_serp_positions|newborn_runs)/i.test(c.sql)), false);
    assert.equal(offSql.calls.some((c) => /DELETE FROM competitor_history_snapshots target/i.test(c.sql)), false, 'Class C competitor_history_snapshots must NOT run when retention_enabled=FALSE');

    // With retention_enabled = TRUE: kspp & ksgu each run strictly ONCE (0 double-deletion in Class B)
    const onSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*retention_enabled\s*=\s*TRUE/i.test(q)) return [{ workspace_id: 1, retention_days: 95 }];
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) return [{ ad_identity_key: 'ad1' }];
      if (/DELETE FROM keyword_serp_guest_unresolved/i.test(q)) return [{ image_signature: 'sig1' }];
      if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ pin_id: '9001' }];
      return [];
    });
    const onRes = await runTelemetryRetentionPruner(onSql, { maxBatchesPerTable: 1, concurrency: 2 });
    assert.equal(onSql.calls.filter((c) => /DELETE FROM keyword_serp_promoted_pins/i.test(c.sql)).length, 1);
    assert.equal(onSql.calls.filter((c) => /DELETE FROM keyword_serp_guest_unresolved/i.test(c.sql)).length, 1);
    assert.deepEqual([onRes.classes.class_a.keyword_serp_promoted_pins, onRes.classes.class_a.keyword_serp_guest_unresolved, onRes.classes.class_b.keyword_serp_positions], [1, 1, 1]);

    // Stage 6 runMaintenanceRetention reports 34 analyzed tables & orphaned_creators cleanly
    const maintOut = await runMaintenanceRetention({ sql: offSql, argv: [], env: {} });
    assert.equal(maintOut.analyzed_tables, 34);
    assert.equal(maintOut.prune.classes.class_a.orphaned_creators >= 0, true);
  });
});
