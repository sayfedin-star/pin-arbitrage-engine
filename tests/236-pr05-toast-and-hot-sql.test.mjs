/**
 * tests/236-pr05-toast-and-hot-sql.test.mjs
 *
 * PR-05 Offline Behavioral & SQL-Contract Verification (`<= 490 NL`, strict LF, 0 BOM, 0 `node:fs`):
 *  1. UMP TOAST Rewrite Guard (`repository-upsert-sql.mjs`, `repository-upsert-meta-sql.mjs`, `catalog-hydration.mjs`)
 *  2. A2 Inline `domain_official_username` Projection (write-path 0 `OLD.metadata` detoast, 0 `metadata->'domain_official_user'`
 *     stripping, read-path 0 `ump.metadata` dereference across `campaign-creators-surface-sql.mjs` & `creator-verified-domains-sql.mjs`)
 *  3. A3 Anti-Join Fix (`pulse-single-pass-sql.mjs`, `pulse-radar-window-sql.mjs`, `campaign-creators-surface-sql.mjs`:
 *     single hoisted `ws_ignored_pins` + `ws_dismissed_kw_pins` MATERIALIZED CTEs & split `is_displaced = FALSE UNION ALL TRUE`)
 *  4. Index Sargeability (`creator-velocity-anchor-sql.mjs` bare `fci_fs.tracking_mode = 'full_sweep'`) &
 *     `workspace_creator_tracked_pins` `IS DISTINCT FROM` write-storm guards across all 4 `ON CONFLICT` sites.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql } from './helpers/mock-harness.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { executeUmpUpsertBatchSql } from '../src/modules/pins/repository-upsert-sql.mjs';
import {
  buildDomainOfficialUsernameFromMetaSql,
  buildGuardedUmpMetadataOnConflictSql,
  buildGuardedCatalogMetadataOnConflictSql
} from '../src/modules/pins/repository-upsert-meta-sql.mjs';
import { upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import {
  buildPinCreatorProjectedColsSql,
  buildPinCreatorRawHandlesLateralSql,
  buildPinCreatorHandlesLateralSql,
  buildActiveNonDismissedDiscoveryHandlesSql,
  buildFolderFiveSurfaceCreatorHandlesSql
} from '../src/modules/keywords/campaign-creators-surface-sql.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from '../src/modules/creators/creator-verified-domains-sql.mjs';
import { buildSinglePassBreakoutRadarSqlForTest } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { buildPulseWinningCtesSql } from '../src/modules/pulse/pulse-radar-window-sql.mjs';
import { creatorHasFullSweepModeSql } from '../src/modules/creators/creator-velocity-anchor-sql.mjs';
import {
  autoEnrollCreatorTrackedPinsBatch,
  enrollCreatorTrackedPinsByIds
} from '../src/modules/creators/tracked-pins-repo.mjs';
import { handleQuickPeekPinTrack } from '../src/modules/creators/quick-peek-track.mjs';
import { bulkEnrollTrackedPins } from '../src/modules/creators/tracked-pins-service.mjs';

async function renderFrag(frag) {
  const spy = createMockSql(() => []);
  await execComposedSql(spy, frag.strings, ...frag.values);
  return { sql: spy.calls[0]?.sql || '', values: spy.calls[0]?.values || [] };
}

describe('236.1 UMP TOAST Rewrite Guard & Zero Spurious Metadata Key Injection', () => {
  it('wraps ON CONFLICT metadata assignments in IS NOT DISTINCT FROM THEN universal_master_pins.metadata across UMP upsert & catalog hydration', async () => {
    const spy = createMockSql(() => []);
    await executeUmpUpsertBatchSql(
      spy,
      [{ pin_id: '236000000001', save_count: 100, is_hydrated: true, was_live_scraped: true, metadata: { domain_official_user: { username: '@BakeHouse', full_name: 'Bake House', follower_count: 1000, is_verified_merchant: true } } }],
      { isLiveSync: true }
    );
    const upQ = spy.calls[0]?.sql || '';
    const conflictIdx = upQ.indexOf('ON CONFLICT (pin_id) DO UPDATE SET');
    const whereIdx = upQ.indexOf('\n      WHERE (', conflictIdx);
    const setBlock = upQ.slice(conflictIdx, whereIdx);

    // Preserves existing TOAST pointer via direct Var return when computed metadata is unchanged
    assert.match(setBlock, /metadata\s*=\s*CASE\s+WHEN\s*\([\s\S]+\)\s+IS NOT DISTINCT FROM universal_master_pins\.metadata\s+THEN universal_master_pins\.metadata\s+ELSE\s*\([\s\S]+\)\s+END/i);
    // Avoids unconditional injection of empty 'reactions': {} or 'title_tier': 0 on pins lacking those keys
    assert.equal(/jsonb_build_object\(\s*'reactions'\s*,\s*CASE[\s\S]*?'title_tier'\s*,/i.test(setBlock), false);
    assert.match(setBlock, /WHEN\s+\(universal_master_pins\.metadata\s*\?\s*'title_tier'\)\s+OR\s+\(EXCLUDED\.metadata\s*\?\s*'title_tier'\)/i);
    // Must NEVER strip metadata->'domain_official_user'
    assert.equal(/'domain_official_user'\s*,/.test(upQ.slice(0, conflictIdx)), false);
    assert.equal(/-\s*'domain_official_user'/i.test(upQ), false);

    // Direct helper exports also produce TOAST-guarded CASE expressions and validate inputs
    const directUmp = buildGuardedUmpMetadataOnConflictSql(spy, {
      isLiveSync: false,
      stripToastMetaFrag: spy`ARRAY[]::text[]`,
      stripConflictMetaFrag: spy`ARRAY[]::text[]`
    }).text;
    assert.match(directUmp, /IS NOT DISTINCT FROM universal_master_pins\.metadata\s+THEN universal_master_pins\.metadata/i);
    const directCat = buildGuardedCatalogMetadataOnConflictSql(spy, spy`ARRAY[]::text[]`).text;
    assert.match(directCat, /IS NOT DISTINCT FROM universal_master_pins\.metadata\s+THEN universal_master_pins\.metadata/i);

    // catalog-hydration.mjs also guards metadata against redundant TOAST rewrites
    const catSql = createMockSql(() => [{ cnt: 1 }]);
    await upsertMasterCatalogNonDestructiveTx(
      catSql,
      [{ pin_id: '236000000002', title: 'Sourdough', save_count: 250, is_hydrated: true, domain_official_user: { username: '@BakeHouse', full_name: 'Bake House', follower_count: 1000, is_verified_merchant: true } }],
      { skipGuestPromotion: true }
    );
    const catQ = catSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql))?.sql || '';
    assert.match(catQ, /metadata\s*=\s*CASE\s+WHEN\s*\([\s\S]+\)\s+IS NOT DISTINCT FROM universal_master_pins\.metadata\s+THEN universal_master_pins\.metadata\s+ELSE\s*\([\s\S]+\)\s+END/i);
    assert.equal(/-\s*'domain_official_user'/i.test(catQ), false);
  });
});

describe('236.2 A2 Inline domain_official_username Projection (Write & Read Paths)', () => {
  it('maintains domain_official_username strictly from incoming metadata on upsert/hydration/quick-peek with 0 OLD.metadata detoast', async () => {
    const spy = createMockSql(() => []);
    assert.throws(() => buildDomainOfficialUsernameFromMetaSql(spy, 'bad; DROP TABLE x'), TypeError);
    const expr = buildDomainOfficialUsernameFromMetaSql(spy, 'EXCLUDED.metadata').text;
    assert.match(expr, /jsonb_typeof\(EXCLUDED\.metadata\) = 'object' AND jsonb_typeof\(EXCLUDED\.metadata->'domain_official_user'\) = 'object'/i);
    assert.match(expr, /LEFT\(NULLIF\(LOWER\(BTRIM\(REPLACE\(COALESCE\(EXCLUDED\.metadata->'domain_official_user'->>'username', ''\), '@', ''\), E' \\t\\r\\n'\)\), ''\), 128\)/i);

    // repository-upsert-sql.mjs INSERT + ON CONFLICT + WHERE
    await executeUmpUpsertBatchSql(spy, [{ pin_id: '236100000001', save_count: 10, is_hydrated: true, was_live_scraped: true, metadata: {} }], { isLiveSync: true });
    const upQ = spy.calls[0].sql;
    assert.match(upQ, /INSERT INTO universal_master_pins\s*\([\s\S]*domain_official_username[\s\S]*\)\s*SELECT[\s\S]*cb\.effective_metadata->'domain_official_user'->>'username'/i);
    const domAssignMatch = upQ.match(/domain_official_username\s*=\s*CASE[\s\S]*?END,/i);
    assert.ok(domAssignMatch, 'repository-upsert-sql must update domain_official_username on conflict');
    assert.equal(/universal_master_pins\.metadata/i.test(domAssignMatch[0]), false, 'domain_official_username SET must never detoast OLD.metadata');
    assert.match(domAssignMatch[0], /COALESCE\(NULLIF\(EXCLUDED\.domain_official_username,\s*''\),\s*universal_master_pins\.domain_official_username\)/i);
    assert.match(upQ, /EXCLUDED\.domain_official_username IS NOT NULL AND EXCLUDED\.domain_official_username IS DISTINCT FROM universal_master_pins\.domain_official_username/i);

    // catalog-hydration.mjs INSERT + ON CONFLICT + WHERE
    const catSql = createMockSql(() => [{ cnt: 1 }]);
    await upsertMasterCatalogNonDestructiveTx(catSql, [{ pin_id: '236100000002', title: 'Loaf', save_count: 50, is_hydrated: true }], { skipGuestPromotion: true });
    const catQ = catSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql)).sql;
    assert.match(catQ, /INSERT INTO universal_master_pins\s*\([\s\S]*domain_official_username[\s\S]*\)\s*SELECT[\s\S]*metadata_patch->'domain_official_user'->>'username'/i);
    assert.match(catQ, /domain_official_username\s*=\s*COALESCE\(NULLIF\(EXCLUDED\.domain_official_username,\s*''\),\s*universal_master_pins\.domain_official_username\)/i);
    assert.match(catQ, /EXCLUDED\.domain_official_username IS NOT NULL AND EXCLUDED\.domain_official_username IS DISTINCT FROM universal_master_pins\.domain_official_username/i);
  });

  it('reads ump.domain_official_username directly in campaign-creators-surface-sql & creator-verified-domains-sql with 0 ump.metadata dereference', async () => {
    const spy = createMockSql(() => []);
    const proj = buildPinCreatorProjectedColsSql(spy, 'ump').text;
    const rawLat = buildPinCreatorRawHandlesLateralSql(spy, { umpAlias: 'ump', lateralAlias: 'h' }).text;
    const roleLat = buildPinCreatorHandlesLateralSql(spy, { umpAlias: 'ump', lateralAlias: 'h' }).text;
    const discAll = buildActiveNonDismissedDiscoveryHandlesSql(spy, { workspaceId: 2, folderId: null }).text;
    const folderFive = buildFolderFiveSurfaceCreatorHandlesSql(spy, { workspaceId: 2, folderId: 14 }).text;

    for (const [label, text] of [
      ['buildPinCreatorProjectedColsSql', proj],
      ['buildPinCreatorRawHandlesLateralSql', rawLat],
      ['buildPinCreatorHandlesLateralSql', roleLat],
      ['buildActiveNonDismissedDiscoveryHandlesSql', discAll],
      ['buildFolderFiveSurfaceCreatorHandlesSql', folderFive]
    ]) {
      assert.match(text, /ump\.domain_official_username/i, `${label} must read ump.domain_official_username`);
      assert.equal(/ump\.metadata/i.test(text), false, `${label} must not dereference ump.metadata`);
    }

    const vdSql = createMockSql(() => []);
    await resolveCreatorVerifiedDomainsFromDb(vdSql, {
      compId: 10,
      username: 'bakehouse',
      websiteUrl: '',
      metadata: {},
      wid: 2,
      effectiveFullSweep: true
    });
    const claimCall = vdSql.calls.find((c) => /WITH board_pin_ids AS MATERIALIZED/i.test(c.sql));
    assert.ok(claimCall, 'resolveCreatorVerifiedDomainsFromDb must execute pin claim SQL');
    assert.match(claimCall.sql, /ump\.domain_official_username IS NOT NULL[\s\S]*THEN ump\.domain_official_username/i);
    assert.match(claimCall.sql, /AND ump\.domain_official_username = \$\d+/i);
    assert.equal(/ump\.metadata/i.test(claimCall.sql), false, 'creator-verified-domains-sql must never dereference ump.metadata');
  });
});

describe('236.3 A3 Anti-Join Fix (Hoisted MATERIALIZED CTEs & Split is_displaced UNION ALL)', () => {
  it('hoists ws_ignored_pins (once) & ws_dismissed_kw_pins and splits is_displaced in pulse-single-pass-sql across scoped/unscoped & 24h/3d', async () => {
    for (const folderIdNum of [null, 14]) {
      for (const windowParam of ['24h', '3d']) {
        const built = buildSinglePassBreakoutRadarSqlForTest({ wid: 2, folderIdNum, windowParam });
        const { sql: q } = await renderFrag(built.query);
        const tag = `pulse(fid=${folderIdNum},win=${windowParam})`;

        assert.equal((q.match(/ws_ignored_pins\s+AS\s+MATERIALIZED/gi) || []).length, 1, `${tag}: ws_ignored_pins must be materialized strictly ONCE`);
        assert.equal((q.match(/ws_dismissed_kw_pins\s+AS\s+MATERIALIZED/gi) || []).length, 1, `${tag}: ws_dismissed_kw_pins must be materialized strictly ONCE`);
        assert.equal(/OR\s*\(\s*ksp\.is_displaced\s*=\s*TRUE\s+AND/i.test(q), false, `${tag}: must eliminate OR-wrapped displaced anti-join`);
        assert.equal(/FROM\s+keyword_ignored_pins\s+kip_ws\b/i.test(q), false, `${tag}: anchor lateral must reuse hoisted ws_ignored_pins`);
        assert.match(
          q,
          /JOIN\s+keyword_serp_positions\s+ksp\s+ON\s+ksp\.workspace_id\s*=\s*\$\d+\s+AND\s+ksp\.keyword_id\s*=\s*ak\.keyword_id\s+AND\s+ksp\.is_displaced\s*=\s*FALSE[\s\S]*NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+ws_ignored_pins\s+wip[\s\S]*UNION\s+ALL[\s\S]*AND\s+ksp\.is_displaced\s*=\s*TRUE[\s\S]*NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+ws_dismissed_kw_pins\s+wdp/i,
          `${tag}: must split active_serp (FALSE) UNION ALL displaced_vault (TRUE) with top-level CTE anti-joins`
        );
      }
    }

    // Standalone buildPulseWinningCtesSql defaults to emitting ws_ignored_pins when reuseHoistedIgnoredPins is omitted
    const standaloneWin = await renderFrag(buildPulseWinningCtesSql({ safeWid: 2, safeFid: null }));
    assert.match(standaloneWin.sql, /ws_ignored_pins\s+AS\s+MATERIALIZED/i);
    const reusedWin = await renderFrag(buildPulseWinningCtesSql({ safeWid: 2, safeFid: null, reuseHoistedIgnoredPins: true }));
    assert.equal(/ws_ignored_pins\s+AS\s+MATERIALIZED/i.test(reusedWin.sql), false);
    assert.match(reusedWin.sql, /LEFT\s+JOIN\s+ws_ignored_pins\s+wip/i);
  });

  it('hoists ws_ignored_pins & ws_dismissed_kw_pins and splits is_displaced in campaign-creators-surface-sql', () => {
    const spy = createMockSql(() => []);
    for (const opts of [
      { workspaceId: null, folderId: null },
      { workspaceId: 2, folderId: null },
      { workspaceId: 2, folderId: 14 },
      { workspaceId: 2, folderId: null, ignoredCteAlias: 'ws_ignored' }
    ]) {
      const q = buildActiveNonDismissedDiscoveryHandlesSql(spy, opts).text;
      const tag = JSON.stringify(opts);

      assert.match(q, /ws_dismissed_kw_pins\s+AS\s+MATERIALIZED/i, `${tag}: must hoist ws_dismissed_kw_pins`);
      if (opts.ignoredCteAlias && opts.workspaceId !== null) {
        assert.equal(/ws_ignored_pins\s+AS\s+MATERIALIZED/i.test(q), false, `${tag}: reuses caller ignoredCteAlias`);
        assert.match(q, /FROM\s+ws_ignored\s+kip/i);
      } else {
        assert.match(q, /ws_ignored_pins\s+AS\s+MATERIALIZED/i, `${tag}: must hoist ws_ignored_pins`);
      }
      assert.equal(/OR\s*\(\s*ksp\.is_displaced\s*=\s*TRUE\s+AND/i.test(q), false, `${tag}: must eliminate OR-wrapped displaced anti-join`);
      assert.equal(/ksp\.is_displaced\s+IN\s*\(\s*FALSE\s*,\s*TRUE\s*\)/i.test(q), false, `${tag}: must split unfoldered SERP is_displaced`);
      assert.match(
        q,
        /FROM\s+keyword_folder_items\s+kfi\s+JOIN\s+keyword_serp_positions\s+ksp\s+ON\s+ksp\.workspace_id\s*=\s*kfi\.workspace_id\s+AND\s+ksp\.keyword_id\s*=\s*kfi\.keyword_id\s+AND\s+ksp\.is_displaced\s*=\s*FALSE[\s\S]*UNION\s+ALL[\s\S]*FROM\s+keyword_folder_items\s+kfi\s+JOIN\s+keyword_serp_positions\s+ksp\s+ON\s+ksp\.workspace_id\s*=\s*kfi\.workspace_id\s+AND\s+ksp\.keyword_id\s*=\s*kfi\.keyword_id\s+AND\s+ksp\.is_displaced\s*=\s*TRUE[\s\S]*FROM\s+ws_dismissed_kw_pins\s+cdp/i,
        `${tag}: foldered SERP must query keyword_folder_items directly and split FALSE UNION ALL TRUE against ws_dismissed_kw_pins`
      );
      if (opts.workspaceId !== null) {
        const expectedPushdowns = opts.folderId === null ? 4 : 2;
        assert.equal(
          (q.match(/AND\s+ksp\.workspace_id\s*=\s*\$\d+/gi) || []).length,
          expectedPushdowns,
          `${tag}: must push explicit ksp.workspace_id = $N onto every SERP branch for idx_ksp_ws_kw_displaced_cov`
        );
      }
    }
  });
});

describe('236.4 Index Sargeability (fci.tracking_mode) & All 4 wctp IS DISTINCT FROM Guards', () => {
  it('emits bare sargeable fci_fs.tracking_mode = full_sweep in both real-sql and fallback-fragment modes', () => {
    const spyWithUnsafe = Object.assign(createMockSql(() => []), { unsafe: (s) => ({ __raw: s, toString: () => s }) });
    const frag1 = creatorHasFullSweepModeSql(spyWithUnsafe, 2, 'cp');
    const frag2 = creatorHasFullSweepModeSql(null, 2, 'cp');

    for (const [label, txt] of [['sql.unsafe', frag1.text || String(frag1)], ['fallback', String(frag2)]]) {
      assert.match(txt, /fci_fs\.is_active\s*=\s*TRUE[\s\S]*fci_fs\.tracking_mode\s*=\s*'full_sweep'/i, `${label}: must use sargeable fci_fs.tracking_mode equality`);
      assert.equal(/LOWER\s*\(\s*COALESCE\s*\(\s*fci_fs\.tracking_mode/i.test(txt), false, `${label}: must remove LOWER(COALESCE(...)) wrapper`);
    }
  });

  it('guards all 4 workspace_creator_tracked_pins ON CONFLICT DO UPDATE sites with IS DISTINCT FROM', async () => {
    // 1. autoEnrollCreatorTrackedPinsBatch (tracked-pins-repo.mjs)
    const autoSql = createMockSql((q) => (/FROM public\.competitor_profiles/i.test(q) ? [{ id: 10, username_lower: 'baker' }] : []));
    await autoEnrollCreatorTrackedPinsBatch(autoSql, {
      workspaceId: 2,
      enrollmentSource: 'auto_serp',
      sourceFolderId: 7,
      items: [{ pin_id: '236400000001', creator_username: 'baker' }]
    });
    const autoIns = autoSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.match(
      autoIns,
      /WHERE\s+public\.workspace_creator_tracked_pins\.is_active\s+IS\s+DISTINCT\s+FROM\s+TRUE[\s\S]*WHEN\s+public\.workspace_creator_tracked_pins\.enrollment_source\s*=\s*'manual_filter'[\s\S]*IS\s+DISTINCT\s+FROM\s+public\.workspace_creator_tracked_pins\.enrollment_source[\s\S]*COALESCE\(\s*EXCLUDED\.source_folder_id,\s*public\.workspace_creator_tracked_pins\.source_folder_id\s*\)\s+IS\s+DISTINCT\s+FROM\s+public\.workspace_creator_tracked_pins\.source_folder_id/i
    );

    // 2. enrollCreatorTrackedPinsByIds (tracked-pins-repo.mjs)
    const idsSql = createMockSql((q) => (/SELECT DISTINCT ump\.pin_id|WITH visible_pins/i.test(q) ? [{ pin_id: '236400000002' }] : []));
    await enrollCreatorTrackedPinsByIds(idsSql, {
      workspaceId: 2,
      competitorId: 10,
      pinIds: ['236400000002'],
      enrollmentSource: 'manual_filter',
      sourceFolderId: 7
    });
    const idsIns = idsSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.match(
      idsIns,
      /WHERE\s+public\.workspace_creator_tracked_pins\.is_active\s+IS\s+DISTINCT\s+FROM\s+TRUE[\s\S]*EXCLUDED\.enrollment_source\s+IS\s+DISTINCT\s+FROM\s+public\.workspace_creator_tracked_pins\.enrollment_source[\s\S]*COALESCE\(\s*EXCLUDED\.source_folder_id,\s*public\.workspace_creator_tracked_pins\.source_folder_id\s*\)\s+IS\s+DISTINCT\s+FROM\s+public\.workspace_creator_tracked_pins\.source_folder_id/i
    );

    // 3. handleQuickPeekPinTrack (quick-peek-track.mjs)
    const qpSql = createMockSql((q) => (
      /is_active_in_ws/i.test(q)
        ? [{ id: 10, username: 'baker', website_url: 'https://baker.com', profile_status: 'active', deleted_at: null, metadata: {}, is_active_in_ws: true }]
        : []
    ));
    await handleQuickPeekPinTrack(qpSql, {
      workspaceId: 2,
      competitorId: 10,
      pinId: '236400000003',
      action: 'enroll',
      sourceFolderId: 7,
      fetchPinsBatchFromPidgetsFn: async () => new Map([['236400000003', {
        pin_id: '236400000003', creator_username: 'baker', pinner: { username: 'baker' }, title: 'Bun', save_count: 20
      }]])
    });
    const qpWctp = qpSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.match(
      qpWctp,
      /WHERE\s+public\.workspace_creator_tracked_pins\.is_active\s+IS\s+DISTINCT\s+FROM\s+TRUE[\s\S]*public\.workspace_creator_tracked_pins\.enrollment_source\s+IS\s+DISTINCT\s+FROM\s+'manual_filter'[\s\S]*COALESCE\(EXCLUDED\.source_folder_id,\s*public\.workspace_creator_tracked_pins\.source_folder_id\)\s+IS\s+DISTINCT\s+FROM\s+public\.workspace_creator_tracked_pins\.source_folder_id/i
    );
    const qpUmp = qpSql.calls.find((c) => /INSERT INTO public\.universal_master_pins/i.test(c.sql))?.sql || '';
    assert.match(qpUmp, /domain_official_username\s*=\s*COALESCE\(/i);

    // 4. bulkEnrollTrackedPins mode='filter' (tracked-pins-service.mjs)
    const filtSql = createMockSql((q) => (/FROM (?:public\.)?competitor_profiles/i.test(q) ? [{ id: 10, username: 'baker', has_full_sweep: true }] : []));
    await bulkEnrollTrackedPins(filtSql, { workspaceId: 2, competitorId: 10, mode: 'filter', sourceFolderId: 7 });
    const filtIns = filtSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.match(
      filtIns,
      /WHERE\s+public\.workspace_creator_tracked_pins\.is_active\s+IS\s+DISTINCT\s+FROM\s+TRUE[\s\S]*EXCLUDED\.enrollment_source\s+IS\s+DISTINCT\s+FROM\s+public\.workspace_creator_tracked_pins\.enrollment_source[\s\S]*COALESCE\(\s*EXCLUDED\.source_folder_id,\s*public\.workspace_creator_tracked_pins\.source_folder_id\s*\)\s+IS\s+DISTINCT\s+FROM\s+public\.workspace_creator_tracked_pins\.source_folder_id/i
    );
  });
});
