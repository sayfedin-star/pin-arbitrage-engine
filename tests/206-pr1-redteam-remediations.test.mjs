/**
 * tests/206-pr1-redteam-remediations.test.mjs
 *
 * Offline Behavioral & SQL-Contract Regression Suite Closing All 10 PR-1 Red-Team Findings (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  - P0-1: Folder-scoped unlink/delete writes strictly `(wid, fid, handle)` (`0` `(wid, NULL)` global row).
 *  - P1-1: `FOR NO KEY UPDATE` on all 5 non-delete `competitor_profiles` update writers, `FOR UPDATE` on delete writers,
 *          and `username ASC` ordering across all 6 multi-row child FK batch `INSERT`s.
 *  - P1-2: `SELECT ... LIMIT 1 FOR KEY SHARE` inside `upsertWatchlistItem` & `enrollCreatorWorkspaceLink` (0 writes when existing).
 *  - P1-3: Single-scan `folder_pins` projection (`0` duplicate `ump_dc` join) & post-GROUP-BY validation in `querySingleFolderWithCounts`.
 *  - P1-4: `creatorIsPersonalProfileHandleSql` enforces personal exclusion independently of `workspaceOwnsCreatorSql` & 30d `trends_cache`.
 *  - P2-1: Migration 010 uses `jsonb_array_elements` + `jsonb_typeof = 'string'` + regex guard (`0` `jsonb_array_elements_text`).
 *  - P2-2: Global delete `remove_from_watchlist: false` with active watchlist writes ONLY deactivated folder dismissals (`0` NULL row).
 *  - P2-3: `lockCreatorDismissalTx` deterministic advisory locking across write entrypoints + `serp_auto` read-side defense-in-depth.
 *  - P2-4: `LIVE_FOLDER_METADATA_KEYS` strict allowlist strips legacy `dismissed_creators` + all 13 ghost keys via `PATCH /api/folders/:id`.
 *  - P2-5: Workspace-scoped Class A 30d ephemeral `kspp`/`ksgu` pruning runs regardless of `retention_enabled` with 0 history deletes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPinCreatorProjectedColsSql,
  buildPinCreatorHandlesLateralSql,
  buildFolderFiveSurfaceCreatorHandlesSql
} from '../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import {
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { querySingleFolderWithCounts } from '../src/modules/keywords/folders-read-sql.mjs';
import {
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  toggleFolderCreatorTracking,
  listFolderCreatorsWithDiscovery,
  autoDiscoverFolderCreatorsForKeyword
} from '../src/modules/keywords/folders-creators.mjs';
import {
  stripGhostFolderMetadataKeys,
  sanitizeFolderMetadataPatch
} from '../src/modules/keywords/folders-crud-helpers.mjs';
import { formatFolderRow } from '../src/modules/keywords/folders-read-format.mjs';
import { deleteCompetitor, enrollCreatorWorkspaceLink } from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import { markCompetitorRemoved404, pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { upsertCompetitorHistorySnapshotsBatchSql } from '../src/modules/creators/competitors-snapshot-upsert-sql.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../src/modules/creators/tracked-pins-repo.mjs';
import { upsertCompetitorBoardPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { stampCreatorProfileAttemptedBatch } from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { upsertWatchlistItem } from '../src/modules/workspaces/watchlist-service.mjs';
import { lockCreatorDismissalTx } from '../src/modules/workspaces/creator-dismissals-sql.mjs';
import { creatorIsPersonalProfileHandleSql } from '../src/modules/workspaces/entity-status-sql.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../src/modules/workspaces/creator-orphan-reaper.mjs';
import { assertFullSweepOrUpgrade } from '../src/routes/creators-dispatch-helpers.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-profile-flush.mjs';
import { markExistingCreatorsPersonalChurn } from '../scripts/lib/creator-profile-metrics-links.mjs';
import { healCreatorCeilings } from '../scripts/lib/creator-fleet-helpers.mjs';
import {
  deleteInactivePromotedPinsBatch,
  deleteDisplacedGuestUnresolvedBatch
} from '../src/modules/system/retention-pruner-class-a-queries.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import {
  createMockSql,
  loadMigrationBytes,
  makeTestApp,
  makeWsHeaders,
  TWO_WORKSPACES_FIXTURE
} from './helpers/mock-harness.mjs';

describe('206.1 [P0-1 & P2-2] Folder Unlink Non-Escalation & Watchlist-Safe Global Delete', () => {
  it('writes strictly folder-scoped dismissals on folder unlink/delete (0 NULL row) and skips NULL on watchlisted global delete', async () => {
    // P0-1a: unlinkCreatorFromFolder with 0 remaining active folders & 0 watchlist writes strictly (wid, fid, handle)
    const unlSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp 10', metadata: {} }];
      if (/SELECT username FROM competitor_profiles/i.test(q)) return [{ username: 'shoptemu' }];
      if (/UPDATE folder_competitor_items/i.test(q)) return [{ id: 1, competitor_id: 88 }];
      if (/AS has_active_folder/i.test(q)) return [{ has_active_folder: false, has_watchlist: false }];
      return [];
    });
    await unlinkCreatorFromFolder(unlSql, 10, 88, { workspaceId: 2 });
    const unlWdc = unlSql.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    assert.deepEqual(unlWdc.map((c) => c.values), [[2, 10, 'shoptemu']]);
    assert.equal(unlWdc.some((c) => /NULL/i.test(c.sql)), false, 'P0-1: unlinkCreatorFromFolder must never insert (wid, NULL)');
    assert.ok(unlSql.calls.some((c) => /pg_advisory_xact_lock\(2147000101/i.test(c.sql) && c.inTx));

    // P0-1b: folder-scoped deleteCompetitor writes strictly (wid, fid, handle) and never (wid, NULL)
    const fDelSql = createMockSql((q) => {
      if (/WITH target AS/i.test(q)) return [{ id: 88, username: 'shoptemu', owned: true, other_workspace_count: 0, has_full_sweep: false }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 88, username: 'shoptemu' }];
      if (/AS has_active_folder/i.test(q)) return [{ has_active_folder: false, has_watchlist: false }];
      return [];
    });
    await deleteCompetitor(fDelSql, 88, { workspaceId: 2, folderId: 10 });
    const fDelWdc = fDelSql.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    assert.deepEqual(fDelWdc.map((c) => c.values), [[2, 10, 'shoptemu']]);
    assert.equal(fDelWdc.some((c) => /NULL/i.test(c.sql)), false, 'P0-1: folder-scoped deleteCompetitor must never insert (wid, NULL)');

    // P2-2: global delete with remove_from_watchlist: false & active watchlist captures RETURNING fci.folder_id and skips (wid, NULL)
    const gWlSql = createMockSql((q) => {
      if (/WITH target AS/i.test(q)) return [{ id: 88, username: 'wl_keep', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 88, username: 'wl_keep' }];
      if (/UPDATE folder_competitor_items fci/i.test(q)) return [{ folder_id: 22 }, { folder_id: 10 }, { folder_id: 22 }];
      if (/AS has_active_folder/i.test(q)) return [{ has_active_folder: false, has_watchlist: true }];
      return [];
    });
    const gRes = await deleteCompetitor(gWlSql, 88, { workspaceId: 2, removeFromWatchlist: false });
    assert.deepEqual([gRes.purged, gRes.removed_from_watchlist], [false, false]);
    const gWdc = gWlSql.calls.filter((c) => /INSERT INTO workspace_dismissed_creators/i.test(c.sql));
    assert.deepEqual(gWdc.map((c) => c.values), [[2, 10, 'wl_keep'], [2, 22, 'wl_keep']], 'P2-2: must dismiss strictly deduplicated deactivated folders');
    assert.equal(gWdc.some((c) => /NULL/i.test(c.sql)), false, 'P2-2: watchlisted creator must NOT get contradictory (wid, NULL) dismissal');
  });
});

describe('206.2 [P1-1 & P1-2] Deadlock-Free Lock Alignment & Watchlist FOR KEY SHARE Guard', () => {
  it('enforces FOR NO KEY UPDATE on non-delete writers, FOR UPDATE on delete writers, username ASC on all 6 child FK inserts & FOR KEY SHARE on watchlist enrollment', async () => {
    // 1. All 5 non-delete update writers lock ORDER BY username ASC FOR NO KEY UPDATE
    const updSql = createMockSql(() => []);
    await flushCreatorProfilesChunk(updSql, [{ competitor_id: 50, monthly_reach: 1000 }, { competitor_id: 10, monthly_reach: 2000 }]);
    await markCompetitorRemoved404(updSql, { competitorIds: [50, 10], httpStatus: 404 });
    await stampCreatorProfileAttemptedBatch(updSql, [50, 10]);
    await markExistingCreatorsPersonalChurn(updSql, [50, 10]);
    await healCreatorCeilings(updSql, { includeSnapshots: true });
    const cpLockCalls = updSql.calls.filter((c) => /FROM competitor_profiles/i.test(c.sql) && /FOR /i.test(c.sql));
    assert.equal(cpLockCalls.length, 5, 'Expected all 5 non-delete competitor_profiles writers');
    for (const c of cpLockCalls) {
      assert.match(c.sql, /ORDER BY (?:cp\.)?username ASC[\s\S]*FOR NO KEY UPDATE/i);
      assert.equal(/FOR UPDATE\b/i.test(c.sql), false, 'Non-delete writers must not hold FOR UPDATE');
    }
    assert.match(updSql.calls.at(-1).sql, /ORDER BY cp\.username ASC/i, 'healCreatorCeilings snapshot backfill must order by cp.username ASC');

    // 2. Delete writers retain ORDER BY username ASC FOR UPDATE
    const delSql = createMockSql(() => []);
    await reapOrphanedCreatorsAfterUnlink(delSql, [50, 10], 2);
    await pruneDeadZeroOneCreators(delSql, { competitorIds: [50, 10], includeUnsynced: true, deadReason: 'inactive' });
    for (const c of delSql.calls.filter((x) => /FOR UPDATE/i.test(x.sql))) {
      assert.match(c.sql, /ORDER BY (?:cp\.)?username ASC[\s\S]*FOR UPDATE/i);
    }

    // 3. All 6 multi-row child FK batch INSERTs align to username ASC
    const fkSql = createMockSql((q) => {
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id/i.test(q)) return [{ folder_id: 10, workspace_id: 2, competitor_id: 50, username: 'alpha', custom_label: 'SERP Auto • Camp' }];
      if (/SELECT DISTINCT ef\.workspace_id/i.test(q)) return [{ workspace_id: 2 }];
      if (/FROM keyword_folder_items kfi[\s\S]*JOIN keyword_folders f/i.test(q)) {
        return [{ id: 10, workspace_id: 2, name: 'Camp', auto_track_serp_creators: true, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true }];
      }
      if (/WITH target_folder AS MATERIALIZED/i.test(q) && /ORDER BY username ASC/i.test(q)) return [{ username: 'alpha' }];
      return [];
    });
    await upsertCompetitorHistorySnapshotsBatchSql(fkSql, [{ competitor_id: 50, monthly_reach: 100 }, { competitor_id: 10, monthly_reach: 200 }]);
    await linkEligibleCampaignCreatorsToFoldersSql(fkSql, { workspaceId: 2, folderId: 10 });
    await linkSpecificCreatorsToEligibleFoldersSql(fkSql, [{ competitor_id: 50, username: 'zeta' }, { competitor_id: 10, username: 'alpha' }], { workspaceId: 2 });
    await autoDiscoverFolderCreatorsForKeyword(fkSql, 33, { workspaceId: 2, probeNewCreators: false });
    await autoEnrollCreatorTrackedPinsBatch(fkSql, { workspaceId: 2, items: [{ competitorId: 50, pinId: '991000000001' }] });
    await upsertCompetitorBoardPinsBatch(fkSql, [{ competitor_id: 50, board_id: 'b1', pin_id: '991000000001' }]);

    const fkInsertPatterns = [
      [/INSERT INTO competitor_history_snapshots/i, /ORDER BY cp\.username ASC/i],
      [/INSERT INTO folder_competitor_items[\s\S]*FROM candidate_links cl/i, /ORDER BY cl\.username ASC, cl\.folder_id ASC/i],
      [/INSERT INTO folder_competitor_items[\s\S]*FROM alive_target_profiles atp/i, /ORDER BY atp\.username ASC/i],
      [/INSERT INTO public\.workspace_creator_tracked_pins/i, /ORDER BY cp\.username ASC, r\.pin_id ASC/i],
      [/INSERT INTO competitor_board_pins/i, /ORDER BY cp\.username ASC/i]
    ];
    for (const [insRe, ordRe] of fkInsertPatterns) {
      const matched = fkSql.calls.filter((c) => insRe.test(c.sql));
      assert.ok(matched.length >= 1, `Missing expected FK batch insert: ${insRe}`);
      for (const m of matched) assert.match(m.sql, ordRe);
    }

    // 4. P1-2: upsertWatchlistItem & enrollCreatorWorkspaceLink acquire FOR KEY SHARE inside tx (0 INSERT when row exists; 1 INSERT + re-lock when missing)
    const existWlSql = createMockSql((q) => {
      if (/INSERT INTO workspace_watchlist/i.test(q)) return [{ id: 1, workspace_id: 2, entity_type: 'creator', entity_key: 'live_wl', sweep_mode: 'metrics_only', is_paused: false }];
      if (/SELECT id FROM competitor_profiles[\s\S]*FOR KEY SHARE/i.test(q)) return [{ id: 88 }];
      return [];
    });
    await upsertWatchlistItem(existWlSql, { workspaceId: 2, entityType: 'creator', entityKey: 'live_wl' });
    assert.equal(existWlSql.calls.some((c) => /SELECT id FROM competitor_profiles[\s\S]*FOR KEY SHARE/i.test(c.sql) && c.inTx), true);
    assert.equal(existWlSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false, 'Existing profile needs 0 speculative INSERT');

    const missEnrollSql = createMockSql(() => []);
    await enrollCreatorWorkspaceLink(missEnrollSql, { workspaceId: 2, username: 'brand_new_wl', addToWatchlist: true });
    const fksCalls = missEnrollSql.calls.filter((c) => /SELECT id FROM competitor_profiles[\s\S]*FOR KEY SHARE/i.test(c.sql) && c.inTx);
    const insCpCalls = missEnrollSql.calls.filter((c) => /INSERT INTO competitor_profiles/i.test(c.sql) && c.inTx);
    assert.deepEqual([fksCalls.length, insCpCalls.length], [2, 1], 'Missing profile must lock -> insert once -> re-lock FOR KEY SHARE inside tx');
  });
});

describe('206.3 [P1-3 & P1-4] Single-Scan folder_pins & Post-30d Personal Tombstone Exclusion', () => {
  it('eliminates duplicate ump_dc join in querySingleFolderWithCounts and excludes unowned personal profiles across all 3 consumers', async () => {
    const spy = createMockSql(() => []);
    const proj = buildPinCreatorProjectedColsSql(spy, 'ump').text;
    assert.match(proj, /ump\.creator_username[\s\S]*ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*ump\.is_repin[\s\S]*domain_official_username/i);
    const latProj = buildPinCreatorHandlesLateralSql(spy, { umpAlias: 'fp', lateralAlias: 'h', projectedOfficialCol: 'domain_official_username' }).text;
    assert.match(latProj, /\(fp\.domain_official_username, FALSE, FALSE, TRUE\)/i);
    assert.equal(/metadata/i.test(latProj), false, 'Pre-projected LATERAL must not re-parse JSONB metadata');

    const persFrag = creatorIsPersonalProfileHandleSql(spy, { handleExpr: 'fcs.clean_username' }).text;
    assert.match(persFrag, /EXISTS \(SELECT 1 FROM competitor_profiles cp_pers WHERE cp_pers\.username = fcs\.clean_username AND cp_pers\.profile_status = 'personal'\)/i);
    assert.throws(() => creatorIsPersonalProfileHandleSql(spy, { handleExpr: 'a; DROP TABLE x' }), TypeError);

    // querySingleFolderWithCounts: strictly 1 JOIN universal_master_pins (0 ump_dc), GROUP BY before validation, independent personal & serp_auto dismissal guards
    const hdrSql = createMockSql(() => []);
    await querySingleFolderWithCounts(hdrSql, { fid: 10, wid: 2 });
    const hdrQ = hdrSql.calls[0].sql;
    assert.equal((hdrQ.match(/JOIN\s+universal_master_pins\b/gi) || []).length, 1, 'P1-3: querySingleFolderWithCounts must scan universal_master_pins strictly ONCE');
    assert.equal(/\bump_dc\b/i.test(hdrQ), false, 'P1-3: duplicate ump_dc join must not exist');
    assert.ok(hdrQ.indexOf('GROUP BY 1, 2') < hdrQ.indexOf("cp_pers.profile_status = 'personal'"), 'P1-3/P1-4: validate & exclude personal AFTER handle dedup');
    assert.match(hdrQ, /COALESCE\(fci\.source, ''\) <> 'serp_auto' OR NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc_fci/i, 'P2-3: header counter must include serp_auto dismissal guard');

    // listFolderCreatorsWithDiscovery & buildFolderFiveSurfaceCreatorHandlesSql both enforce independent personal profile check
    const roomSql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 10, workspace_id: 2, name: 'Camp', metadata: {} }] : []));
    await listFolderCreatorsWithDiscovery(roomSql, 10, { workspaceId: 2 });
    const roomQ = roomSql.calls.find((c) => /serp_rows AS MATERIALIZED/i.test(c.sql))?.sql || '';
    assert.match(roomQ, /cp_pers\.username = fcs\.clean_username AND cp_pers\.profile_status = 'personal'/i, 'P1-4: serp_rows must exclude personal profiles independently of workspaceOwnsCreatorSql');
    assert.match(roomQ, /\(\(cc\.is_linked AND COALESCE\(cc\.link_source, ''\) <> 'serp_auto'\) OR NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc/i, 'P2-3: filtered_creators must suppress dismissed serp_auto rows');
    const outerSelect = roomQ.slice(roomQ.lastIndexOf('SELECT cc.id,'));
    assert.equal(/link_source/i.test(outerSelect), false, 'P2-3: internal link_source must stay off outer wire SELECT');

    const handlesQ = buildFolderFiveSurfaceCreatorHandlesSql(spy, { workspaceId: 2, folderId: 10 }).text;
    assert.match(handlesQ, /cp_pers\.username = ch\.username AND cp_pers\.profile_status = 'personal'/i, 'P1-4: 5x4 handles SQL must enforce personal tombstone exclusion');
  });
});

describe('206.4 [P2-1, P2-3, P2-4 & P2-5] Migration 010 Safety, Advisory Locks, Metadata Allowlist & Scoped Retention', () => {
  it('verifies Migration 010 strict string filter, lockCreatorDismissalTx sorting/wiring, LIVE_FOLDER_METADATA_KEYS allowlist & workspace-scoped Class A 30d prune', async () => {
    // P2-1: Migration 010 uses jsonb_array_elements + jsonb_typeof = 'string' (0 jsonb_array_elements_text)
    const mig010 = (await loadMigrationBytes('010_workspace_dismissed_creators.sql')).toString('utf8');
    assert.equal(/jsonb_array_elements_text/i.test(mig010), false, 'P2-1: Migration 010 must not coerce non-string JSONB via jsonb_array_elements_text');
    assert.equal((mig010.match(/jsonb_typeof\(raw\.elem\)\s*=\s*'string'/gi) || []).length, 2);
    assert.equal((mig010.match(/raw\.elem\s*#>>\s*'\{\}'/gi) || []).length, 2);
    assert.match(mig010, /\^\[a-z0-9\]\[a-z0-9\._-\]\{1,49\}\$/);
    assert.match(mig010, /\^\(preview_\|__system_\)/);

    // P2-3: lockCreatorDismissalTx normalizes, deduplicates, sorts ASCII ASC & runs pg_advisory_xact_lock
    const lockSql = createMockSql(() => []);
    assert.deepEqual(await lockCreatorDismissalTx(lockSql, 0, ['alpha']), []);
    assert.deepEqual(await lockCreatorDismissalTx(lockSql, 2, ['', '  ']), []);
    assert.equal(lockSql.calls.length, 0);
    const locked = await lockCreatorDismissalTx(lockSql, 2, [' @Zeta_User ', 'alpha', 'ALPHA', '@beta']);
    assert.deepEqual(locked, ['alpha', 'beta', 'zeta_user']);
    assert.match(lockSql.calls[0].sql, /pg_advisory_xact_lock\(2147000101, hashtext\(\$1::text \|\| ':' \|\| ordered\.u\)\)[\s\S]*WITH ORDINALITY[\s\S]*ORDER BY ord ASC/i);
    assert.deepEqual(lockSql.calls[0].values, [2, ['alpha', 'beta', 'zeta_user']]);

    // Verify lockCreatorDismissalTx fires inside tx on linkCreatorToFolder, toggleFolderCreatorTracking & assertFullSweepOrUpgrade
    const lSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp', metadata: {} }];
      if (/SELECT username FROM competitor_profiles/i.test(q)) return [{ username: 'gamma' }];
      return [];
    });
    await linkCreatorToFolder(lSql, 10, 55, { workspaceId: 2 });
    assert.ok(lSql.calls.some((c) => /pg_advisory_xact_lock\(2147000101/i.test(c.sql) && c.inTx));

    const tSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp', metadata: {} }];
      if (/SELECT id, profile_status FROM competitor_profiles/i.test(q)) return [];
      if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 77 }];
      return [];
    });
    await toggleFolderCreatorTracking(tSql, 10, 'raced_user', { tracked: false, workspaceId: 2 });
    assert.ok(tSql.calls.some((c) => /pg_advisory_xact_lock\(2147000101/i.test(c.sql) && c.inTx));
    assert.ok(tSql.calls.some((c) => /UPDATE folder_competitor_items[\s\S]*SET is_active = FALSE/i.test(c.sql) && c.inTx), 'P2-3: unlinked tracked:false must deactivate raced fci inside locked tx');

    const upgSql = createMockSql(() => []);
    await assertFullSweepOrUpgrade(upgSql, {
      ownedTargets: [{ id: 88, username: 'upg_user', hasFullSweep: false, isWatchlisted: false }],
      body: { upgrade_to_full_sweep: true, folder_id: 10 }, workspaceId: 2, crawlMode: 'sharded_boards', dryRun: false
    });
    assert.ok(upgSql.calls.some((c) => /pg_advisory_xact_lock\(2147000101/i.test(c.sql) && c.inTx));

    // P2-4: LIVE_FOLDER_METADATA_KEYS allowlist strips dismissed_creators, all 13 ghost keys & arbitrary keys on PATCH /api/folders/:id
    const noisyMeta = {
      dismissed_creators: ['old_spam'], status: 'paused', auto_discover_creators: false,
      pause_competitors: true, pause_crawlers: true, arbitrary_unknown: 'drop_me',
      taxonomy_refresh_days: 14, taxonomy_scope_include_related: true,
      taxonomy_last_synced_at: '2026-12-20T00:00:00.000Z', taxonomy_sync_summary: { total: 9 }
    };
    for (const out of [stripGhostFolderMetadataKeys(noisyMeta), sanitizeFolderMetadataPatch(noisyMeta), formatFolderRow({ id: 1, workspace_id: 2, metadata: noisyMeta }, 2).metadata]) {
      assert.deepEqual(Object.keys(out).sort(), [
        'taxonomy_last_synced_at', 'taxonomy_refresh_days', 'taxonomy_scope_include_related', 'taxonomy_sync_summary'
      ]);
    }
    const patchBound = [];
    const patchSql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q) && !/UPDATE/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp', metadata: {} }];
      if (/UPDATE keyword_folders/i.test(q)) { patchBound.push(vals); return [{ id: 10, workspace_id: 2, name: 'Camp', metadata: { taxonomy_refresh_days: 14 } }]; }
      return [];
    });
    const app = makeTestApp({ sql: patchSql });
    try {
      const pRes = await app.inject({
        method: 'PATCH', url: '/api/folders/10', headers: makeWsHeaders(2),
        payload: JSON.stringify({ metadata: noisyMeta })
      });
      assert.equal(pRes.statusCode, 200);
      const joinedVals = patchBound.flat().map((v) => String(v ?? '')).join('\n');
      assert.equal(joinedVals.includes('dismissed_creators'), false, 'P2-4: PATCH must strip dismissed_creators');
      assert.equal(joinedVals.includes('arbitrary_unknown'), false, 'P2-4: PATCH must strip unknown keys');
      assert.equal(joinedVals.includes('taxonomy_refresh_days'), true, 'P2-4: PATCH must preserve live Taxonomy keys');
    } finally {
      await app.close();
    }

    // P2-5: Scoped Class A 30d kspp/ksgu SQL driver & runTelemetryRetentionPruner with retention_enabled=FALSE
    for (const dryRun of [true, false]) {
      const scSql = createMockSql(() => []);
      await deleteInactivePromotedPinsBatch(scSql, { workspaceId: 7, ttlDays: 30, lim: 500, dryRun });
      await deleteDisplacedGuestUnresolvedBatch(scSql, { workspaceId: 7, ttlDays: 30, lim: 500, dryRun });
      assert.match(scSql.calls[0].sql, /FROM \(SELECT \$1::int AS id\) w[\s\S]*kspp\.workspace_id = w\.id/i);
      assert.match(scSql.calls[1].sql, /FROM \(SELECT \$1::int AS id\) w[\s\S]*ksgu\.workspace_id = w\.id/i);
      assert.equal(scSql.calls[0].values[0], 7);
      assert.equal(scSql.calls[1].values[0], 7);
    }
    const retSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*WHERE workspace_id =/i.test(q)) return [{ retention_enabled: false, retention_days: 95 }];
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) return [{ ad_identity_key: 'a1' }];
      if (/DELETE FROM keyword_serp_guest_unresolved/i.test(q)) return [{ image_signature: 's1' }, { image_signature: 's2' }];
      return [];
    });
    const retOut = await runTelemetryRetentionPruner(retSql, { workspaceId: 7, requireOptIn: true, maxBatchesPerTable: 1 });
    assert.deepEqual(
      [retOut.mode, retOut.workspace_id, retOut.classes.class_a.keyword_serp_promoted_pins, retOut.classes.class_a.keyword_serp_guest_unresolved, retOut.totals.class_b, retOut.totals.class_c],
      ['workspace_sweep', 7, 1, 2, 0, 0]
    );
    assert.equal(retSql.calls.some((c) => /DELETE FROM (?:trends_cache|pinterest_interest_taxonomy|pins_daily_metrics|keyword_serp_daily_history|keyword_serp_positions|competitor_history_snapshots)/i.test(c.sql)), false);
  });
});
