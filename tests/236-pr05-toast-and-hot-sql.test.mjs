/**
 * tests/236-pr05-toast-and-hot-sql.test.mjs
 *
 * PR-05 Offline Behavioral & SQL-Contract Verification (`<= 490 NL`, strict LF, 0 BOM, 0 `node:fs`):
 *  1. UMP TOAST Single-Eval (`OFFSET 0`) & 0 No-Op `OLD.metadata` Detoast (`repository-upsert-sql.mjs`,
 *     `repository-upsert-meta-sql.mjs`, `catalog-hydration.mjs`, `quick-peek-track.mjs`)
 *  2. A2 Canonical `domain_official_username` Parity (`LTRIM` + `[@\s/?#] -> NULL`), Explicit Insert in
 *     `repository-insert-missing-sql.mjs` & `quick-peek-track.mjs`, and Hot-Reader Rollout
 *     (`campaign-creators-surface-sql.mjs`, `creator-verified-domains-sql.mjs`, `domain-official-owners-cache.mjs`,
 *     `quick-peek-admission.mjs`, `dossier-domain-summary.mjs`)
 *  3. A3 Anti-Join & Plan Fixes (`pulse-single-pass-sql.mjs` `O(D)` `ws_dismissed_pins` + split `newborn`,
 *     `pulse-radar-window-sql.mjs` reused `ws_dismissed_pins`, `campaign-creators-surface-sql.mjs` narrow CTEs)
 *  4. Complete `fci.tracking_mode = 'full_sweep'` Sargeability Rollout (all 8 remaining readers) &
 *     `wctp` SSOT (`buildWctpOnConflictUpsertSql`), fill-only `source_folder_id`, sticky active source & unified `enrolled_count`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql } from './helpers/mock-harness.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { executeUmpUpsertBatchSql } from '../src/modules/pins/repository-upsert-sql.mjs';
import { executeUmpInsertMissingOnlyBatchSql } from '../src/modules/pins/repository-insert-missing-sql.mjs';
import {
  extractCanonicalDomainOfficialUsername,
  buildDomainOfficialUsernameFromMetaSql,
  buildGuardedUmpMetadataOnConflictSql,
  buildGuardedCatalogMetadataOnConflictSql,
  buildGuardedQuickPeekMetadataOnConflictSql
} from '../src/modules/pins/repository-upsert-meta-sql.mjs';
import { upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import {
  buildPinCreatorProjectedColsSql,
  buildPinCreatorRawHandlesLateralSql,
  buildPinCreatorHandlesLateralSql,
  buildActiveNonDismissedDiscoveryHandlesSql,
  buildFolderFiveSurfaceCreatorHandlesSql
} from '../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from '../src/modules/creators/creator-verified-domains-sql.mjs';
import { admitQuickPeekCreator } from '../src/modules/creators/quick-peek-admission.mjs';
import {
  buildRollupOwnerSignalsCtesFrag,
  warmWorkspaceDomainOwnersCache
} from '../src/modules/domains/domain-official-owners-cache.mjs';
import { buildSinglePassBreakoutRadarSqlForTest } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { buildPulseWinningCtesSql } from '../src/modules/pulse/pulse-radar-window-sql.mjs';
import { creatorHasFullSweepModeSql } from '../src/modules/creators/creator-velocity-anchor-sql.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../src/modules/workspaces/workspace-velocity-sql.mjs';
import { queryConsolidateCreatorMatrix } from '../scripts/lib/creator-fleet-consolidate-queries.mjs';
import {
  queryActiveCreatorsForDispatch,
  queryDispatchTelemetryCounts
} from '../scripts/lib/creator-fleet-helpers.mjs';
import { syncPhase1ABoardsMetadataPass } from '../scripts/lib/creator-velocity-board-gate.mjs';
import {
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep
} from '../scripts/lib/creator-velocity-context.mjs';
import {
  autoEnrollCreatorTrackedPinsBatch,
  enrollCreatorTrackedPinsByIds
} from '../src/modules/creators/tracked-pins-repo.mjs';
import { buildWctpOnConflictUpsertSql } from '../src/modules/creators/tracked-pins-repo-sql.mjs';
import { handleQuickPeekPinTrack } from '../src/modules/creators/quick-peek-track.mjs';
import { bulkEnrollTrackedPins } from '../src/modules/creators/tracked-pins-service.mjs';

async function renderFrag(frag) {
  const spy = createMockSql(() => []);
  await execComposedSql(spy, frag.strings, ...frag.values);
  return { sql: spy.calls[0]?.sql || '', values: spy.calls[0]?.values || [] };
}

const SINGLE_EVAL_TOAST_RE = /metadata\s*=\s*\(\s*SELECT\s+CASE\s+WHEN\s+m\.next_meta\s+IS\s+NOT\s+DISTINCT\s+FROM\s+universal_master_pins\.metadata\s+THEN\s+universal_master_pins\.metadata\s+ELSE\s+m\.next_meta\s+END\s+FROM\s*\(\s*SELECT\s*\([\s\S]+\)\s+AS\s+next_meta\s+OFFSET\s+0\s*\)\s+m\s*\)/i;

describe('236.1 UMP TOAST Single-Eval (OFFSET 0) & Zero No-Op OLD.metadata Detoast', () => {
  it('evaluates metadata candidate strictly ONCE (OFFSET 0) across UMP upsert, catalog hydration & quick-peek and guards no-op WHERE clauses', async () => {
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
    const whereBlock = upQ.slice(whereIdx);

    assert.match(setBlock, SINGLE_EVAL_TOAST_RE, 'UMP upsert must wrap metadata candidate in single-eval OFFSET 0 TOAST guard');
    assert.equal((setBlock.match(/clock_timestamp\(\)/gi) || []).length, 1, 'Single-eval OFFSET 0 must invoke volatile clock_timestamp() strictly ONCE');
    assert.equal(/jsonb_build_object\(\s*'reactions'\s*,\s*CASE[\s\S]*?'title_tier'\s*,/i.test(setBlock), false);
    assert.match(setBlock, /WHEN\s+\(universal_master_pins\.metadata\s*\?\s*'title_tier'\)\s+OR\s+\(EXCLUDED\.metadata\s*\?\s*'title_tier'\)/i);
    assert.equal(/'domain_official_user'\s*,/.test(upQ.slice(0, conflictIdx)), false);
    assert.equal(/-\s*'domain_official_user'/i.test(upQ), false);

    // P1-3(b): 0 no-op OLD.metadata detoast in repository-upsert-sql WHERE
    assert.match(whereBlock, /EXCLUDED\.is_hydrated\s*=\s*TRUE\s+AND\s+EXCLUDED\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\)\s*=\s*FALSE\s+AND\s+\(universal_master_pins\.metadata\s*\?\s*'hydration_attempted_utc'\s+OR\s+universal_master_pins\.metadata\s*\?\s*'hydration_attempted_at'\)/i);
    assert.equal(/COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\)\s*=\s*TRUE\s+AND\s+universal_master_pins\.save_count\s+IS\s+NOT\s+NULL\)\)\s+AND\s+\(universal_master_pins\.metadata\s*\?\s*'hydration_attempted_utc'\)/i.test(whereBlock), false);
    assert.match(whereBlock, /EXCLUDED\.metadata->'annotations_with_links'\s+IS\s+NOT\s+NULL\s+AND\s+jsonb_typeof\(EXCLUDED\.metadata->'annotations_with_links'\)\s*=\s*'array'\s+AND\s+jsonb_array_length\(EXCLUDED\.metadata->'annotations_with_links'\)\s*>\s*0\s+AND\s+\(jsonb_typeof\(universal_master_pins\.metadata->'annotations_with_links'\)\s*<>\s*'array'/i);

    // Direct helper exports all use single-eval OFFSET 0 TOAST guard
    const directUmp = buildGuardedUmpMetadataOnConflictSql(spy, {
      isLiveSync: false, stripToastMetaFrag: spy`ARRAY[]::text[]`, stripConflictMetaFrag: spy`ARRAY[]::text[]`
    }).text;
    const directCat = buildGuardedCatalogMetadataOnConflictSql(spy, spy`ARRAY[]::text[]`).text;
    const directQp = buildGuardedQuickPeekMetadataOnConflictSql(spy).text;
    for (const [label, txt] of [['ump', directUmp], ['catalog', directCat], ['quick-peek', directQp]]) {
      assert.match(txt, /WHEN\s+m\.next_meta\s+IS\s+NOT\s+DISTINCT\s+FROM\s+universal_master_pins\.metadata\s+THEN\s+universal_master_pins\.metadata[\s\S]*AS\s+next_meta\s+OFFSET\s+0\s*\)\s+m/i, `${label} helper must use single-eval OFFSET 0 guard`);
    }

    // catalog-hydration.mjs: single-eval TOAST guard + EXCLUDED-first WHERE checks (0 no-op detoast)
    const catSql = createMockSql(() => [{ cnt: 1 }]);
    await upsertMasterCatalogNonDestructiveTx(
      catSql,
      [{ pin_id: '236000000002', title: 'Sourdough', save_count: 250, is_hydrated: true, domain_official_user: { username: '@BakeHouse', full_name: 'Bake House', follower_count: 1000, is_verified_merchant: true } }],
      { skipGuestPromotion: true }
    );
    const catQ = catSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql))?.sql || '';
    const catWhere = catQ.slice(catQ.indexOf('\n        WHERE '));
    assert.match(catQ, SINGLE_EVAL_TOAST_RE, 'catalog-hydration must use single-eval OFFSET 0 TOAST guard');
    assert.equal(/-\s*'domain_official_user'/i.test(catQ), false);
    assert.match(catWhere, /COALESCE\(EXCLUDED\.is_hydrated,\s*FALSE\)\s+AND\s+EXCLUDED\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\)\s*=\s*FALSE\s+AND\s+\(universal_master_pins\.metadata\s*\?\s*'hydration_attempted_utc'\s+OR\s+universal_master_pins\.metadata\s*\?\s*'hydration_attempted_at'\)/i);
    assert.match(catWhere, /EXCLUDED\.metadata->'annotations_with_links'\s+IS\s+NOT\s+NULL\s+AND\s+jsonb_typeof\(EXCLUDED\.metadata->'annotations_with_links'\)\s*=\s*'array'[\s\S]*universal_master_pins\.metadata->'annotations_with_links'/i);
    assert.match(catWhere, /EXCLUDED\.metadata->'domain_official_user'\s+IS\s+NOT\s+NULL\s+AND\s+EXCLUDED\.metadata->'domain_official_user'\s+IS\s+DISTINCT\s+FROM\s+universal_master_pins\.metadata->'domain_official_user'/i);
  });
});

describe('236.2 A2 Canonical domain_official_username Parity, Writers & Hot-Reader Rollout', () => {
  it('enforces Mig 013 canonical parity (jsonb_typeof string, LTRIM @, invalid [@\\s/?#] -> NULL) across all UMP writers', async () => {
    const spy = createMockSql(() => []);
    assert.throws(() => buildDomainOfficialUsernameFromMetaSql(spy, 'bad; DROP TABLE x'), TypeError);
    const expr = buildDomainOfficialUsernameFromMetaSql(spy, 'EXCLUDED.metadata').text;
    assert.match(expr, /jsonb_typeof\(EXCLUDED\.metadata\) = 'object' AND jsonb_typeof\(EXCLUDED\.metadata->'domain_official_user'\) = 'object' AND jsonb_typeof\(EXCLUDED\.metadata->'domain_official_user'->'username'\) = 'string'/i);
    assert.match(expr, /LEFT\(LOWER\(LTRIM\(BTRIM\(EXCLUDED\.metadata->'domain_official_user'->>'username'\), '@'\)\), 128\)/i);
    assert.match(expr, /!~\s*'\[@\\s\/\?#\]'/);

    // Pure JS counterpart matches SQL & chk_ump_domain_official_username_canon byte-for-byte
    assert.equal(extractCanonicalDomainOfficialUsername({ username: '  @@BakeHouse_01  ' }), 'bakehouse_01');
    assert.equal(extractCanonicalDomainOfficialUsername({ username: 'a'.repeat(140) }), 'a'.repeat(128));
    for (const bad of [
      null, {}, { username: 123 }, { username: '' }, { username: '@@@' },
      { username: 'foo@bar' }, { username: 'foo bar' }, { username: 'foo/bar' },
      { username: 'foo?x=1' }, { username: 'foo#top' }, { username: '\tfoo\n' }
    ]) {
      assert.equal(extractCanonicalDomainOfficialUsername(bad), null, `Invalid payload ${JSON.stringify(bad)} must coerce to null`);
    }

    // repository-upsert-sql.mjs INSERT + ON CONFLICT + WHERE
    await executeUmpUpsertBatchSql(spy, [{ pin_id: '236100000001', save_count: 10, is_hydrated: true, was_live_scraped: true, metadata: {} }], { isLiveSync: true });
    const upQ = spy.calls[0].sql;
    assert.match(upQ, /INSERT INTO universal_master_pins\s*\([\s\S]*domain_official_username[\s\S]*\)\s*SELECT[\s\S]*LTRIM\(BTRIM\(cb\.effective_metadata->'domain_official_user'->>'username'\),\s*'@'\)/i);
    const domAssignMatch = upQ.match(/domain_official_username\s*=\s*CASE[\s\S]*?END,/i);
    assert.ok(domAssignMatch && !/universal_master_pins\.metadata/i.test(domAssignMatch[0]));
    assert.match(domAssignMatch[0], /COALESCE\(NULLIF\(EXCLUDED\.domain_official_username,\s*''\),\s*universal_master_pins\.domain_official_username\)/i);

    // repository-insert-missing-sql.mjs explicitly populates domain_official_username on INSERT
    const insMissSql = createMockSql(() => []);
    await executeUmpInsertMissingOnlyBatchSql(insMissSql, [{ pin_id: '236100000009', metadata: { domain_official_user: { username: '@BakeHouse' } } }]);
    const insMissQ = insMissSql.calls[0]?.sql || '';
    assert.match(insMissQ, /INSERT INTO universal_master_pins\s*\([\s\S]*domain_official_username[\s\S]*\)\s*SELECT[\s\S]*LTRIM\(BTRIM\(rb\.metadata->'domain_official_user'->>'username'\),\s*'@'\)/i);

    // catalog-hydration.mjs INSERT + ON CONFLICT + WHERE
    const catSql = createMockSql(() => [{ cnt: 1 }]);
    await upsertMasterCatalogNonDestructiveTx(catSql, [{ pin_id: '236100000002', title: 'Loaf', save_count: 50, is_hydrated: true }], { skipGuestPromotion: true });
    const catQ = catSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql)).sql;
    assert.match(catQ, /INSERT INTO universal_master_pins\s*\([\s\S]*domain_official_username[\s\S]*\)\s*SELECT[\s\S]*LTRIM\(BTRIM\(metadata_patch->'domain_official_user'->>'username'\),\s*'@'\)/i);
    assert.match(catQ, /domain_official_username\s*=\s*COALESCE\(NULLIF\(EXCLUDED\.domain_official_username,\s*''\),\s*universal_master_pins\.domain_official_username\)/i);
  });

  it('reads domain_official_username across all A2 hot readers and gates domain-official-owners-cache on domain_official_username IS NOT NULL', async () => {
    const spy = createMockSql(() => []);
    for (const [label, text] of [
      ['buildPinCreatorProjectedColsSql', buildPinCreatorProjectedColsSql(spy, 'ump').text],
      ['buildPinCreatorRawHandlesLateralSql', buildPinCreatorRawHandlesLateralSql(spy, { umpAlias: 'ump', lateralAlias: 'h' }).text],
      ['buildPinCreatorHandlesLateralSql', buildPinCreatorHandlesLateralSql(spy, { umpAlias: 'ump', lateralAlias: 'h' }).text],
      ['buildActiveNonDismissedDiscoveryHandlesSql', buildActiveNonDismissedDiscoveryHandlesSql(spy, { workspaceId: 2, folderId: null }).text],
      ['buildFolderFiveSurfaceCreatorHandlesSql', buildFolderFiveSurfaceCreatorHandlesSql(spy, { workspaceId: 2, folderId: 14 }).text]
    ]) {
      assert.match(text, /ump\.domain_official_username/i, `${label} must read ump.domain_official_username`);
      assert.equal(/ump\.metadata/i.test(text), false, `${label} must not dereference ump.metadata`);
    }

    const vdSql = createMockSql(() => []);
    await resolveCreatorVerifiedDomainsFromDb(vdSql, { compId: 10, username: 'bakehouse', websiteUrl: '', metadata: {}, wid: 2, effectiveFullSweep: true });
    const claimCall = vdSql.calls.find((c) => /WITH board_pin_ids AS MATERIALIZED/i.test(c.sql));
    assert.ok(claimCall && /ump\.domain_official_username IS NOT NULL/i.test(claimCall.sql) && !/ump\.metadata/i.test(claimCall.sql));

    // domain-official-owners-cache.mjs gates metadata detoast on ump.domain_official_username IS NOT NULL
    const { sql: rollupOwnerSql } = await renderFrag(buildRollupOwnerSignalsCtesFrag({ sourceCteName: 'enriched' }));
    assert.match(rollupOwnerSql, /AND\s+ump\.domain_official_username\s+IS\s+NOT\s+NULL\s+AND\s+jsonb_typeof\(ump\.metadata->'domain_official_user'\)\s*=\s*'object'/i);
    const warmSql = createMockSql(() => []);
    await warmWorkspaceDomainOwnersCache(warmSql, 2);
    const warmQ = warmSql.calls[0]?.sql || '';
    assert.match(warmQ, /CASE\s+WHEN\s+ump\.domain_official_username\s+IS\s+NOT\s+NULL\s+THEN\s+ump\.metadata->'domain_official_user'\s+ELSE\s+NULL::jsonb\s+END\s+AS\s+official_user/i);

    // quick-peek-admission.mjs & dossier-domain-summary.mjs read domain_official_username directly
    const qpaSql = createMockSql(() => []);
    await admitQuickPeekCreator(qpaSql, { workspaceId: 2, username: 'bakehouse', domain: 'bakehouse.com' });
    const qpaDomCall = qpaSql.calls.find((c) => /FROM universal_master_pins ump/i.test(c.sql) && /ump\.clean_domain\s*=/i.test(c.sql));
    assert.ok(qpaDomCall && /ump\.domain_official_username/i.test(qpaDomCall.sql));
    assert.equal(/ump\.metadata->'domain_official_user'/i.test(qpaDomCall.sql), false);

    const ddsSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(ddsSql, '236200000001', 2);
    const ddsQ = ddsSql.calls[0]?.sql || '';
    assert.match(ddsQ, /origin_creator_username,\s*domain_official_username/i);
    assert.match(ddsQ, /NULLIF\(BTRIM\(pr\.domain_official_username\),\s*''\)\s+AS\s+meta_handle/i);
    assert.equal(/pr\.metadata->'domain_official_user'->>'username'\s*\),\s*''\)\s+AS\s+meta_handle/i.test(ddsQ), false);
  });
});

describe('236.3 A3 Anti-Join & Plan Fixes (Pulse O(D) ws_dismissed_pins + Newborn Split & Surface Narrow CTEs)', () => {
  it('hoists O(D) ws_dismissed_pins, eliminates Cartesian ws_dismissed_kw_pins & splits newborn across Pulse 24h/3d and fid null/non-null', async () => {
    for (const folderIdNum of [null, 14]) {
      for (const windowParam of ['24h', '3d']) {
        const built = buildSinglePassBreakoutRadarSqlForTest({ wid: 2, folderIdNum, windowParam });
        const { sql: q } = await renderFrag(built.query);
        const tag = `pulse(fid=${folderIdNum},win=${windowParam})`;

        assert.equal((q.match(/ws_ignored_pins\s+AS\s+MATERIALIZED/gi) || []).length, 1, `${tag}: ws_ignored_pins materialized strictly once`);
        assert.equal((q.match(/ws_dismissed_pins\s+AS\s+MATERIALIZED/gi) || []).length, 1, `${tag}: O(D) ws_dismissed_pins materialized strictly once`);
        assert.equal(/ws_dismissed_kw_pins/i.test(q), false, `${tag}: quadratic ws_dismissed_kw_pins must be removed`);
        assert.equal((q.match(/FROM\s+campaign_dismissed_pins\b/gi) || []).length, 1, `${tag}: campaign_dismissed_pins scanned strictly once in ws_dismissed_pins`);
        assert.equal(/OR\s*\(\s*ksp\.is_displaced\s*=\s*TRUE\s+AND/i.test(q), false, `${tag}: must eliminate OR-wrapped displaced anti-join`);
        assert.equal(/FROM\s+keyword_ignored_pins\s+kip_ws\b/i.test(q), false, `${tag}: anchor lateral reuses hoisted ws_ignored_pins`);

        if (folderIdNum === null) {
          assert.match(q, /NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+ws_dismissed_pins\s+wdp\s+JOIN\s+active_campaign_kw_items\s+ack_d\s+ON\s+ack_d\.folder_id\s*=\s*wdp\.folder_id\s+WHERE\s+wdp\.pin_id\s*=\s*ksp\.pin_id\s+AND\s+ack_d\.keyword_id\s*=\s*ksp\.keyword_id\s*\)/i, `${tag}: non-Cartesian displaced_vault anti-join`);
          assert.match(q, /AND\s+wnp\.folder_id\s+IS\s+NULL[\s\S]*UNION\s+ALL[\s\S]*JOIN\s+active_campaigns\s+ac_n\s+ON\s+ac_n\.id\s*=\s*wnp\.folder_id[\s\S]*AND\s+wnp\.folder_id\s+IS\s+NOT\s+NULL[\s\S]*NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+ws_dismissed_pins\s+wdp\s+WHERE\s+wdp\.folder_id\s*=\s*wnp\.folder_id\s+AND\s+wdp\.pin_id\s*=\s*wnp\.pin_id\s*\)/i, `${tag}: split newborn removes SubPlan 9`);
          assert.equal(/wnp\.folder_id\s+IS\s+NULL\s+OR\s+EXISTS/i.test(q), false, `${tag}: zero OR-wrapped newborn active_campaigns subquery`);
        } else {
          assert.match(q, /ws_dismissed_pins\s+AS\s+MATERIALIZED\s*\(\s*SELECT\s+cdp\.folder_id,\s*cdp\.pin_id\s+FROM\s+campaign_dismissed_pins\s+cdp\s+WHERE\s+cdp\.workspace_id\s*=\s*\$\d+\s+AND\s+cdp\.folder_id\s*=\s*\$\d+/i);
          assert.match(q, /AND\s+wnp\.folder_id\s*=\s*\$\d+\s+AND\s+NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+ws_dismissed_pins\s+wdp\s+WHERE\s+wdp\.pin_id\s*=\s*wnp\.pin_id\s*\)/i);
        }
      }
    }

    const standaloneWin = await renderFrag(buildPulseWinningCtesSql({ safeWid: 2, safeFid: null }));
    assert.match(standaloneWin.sql, /ws_ignored_pins\s+AS\s+MATERIALIZED/i);
    assert.match(standaloneWin.sql, /FROM\s+campaign_dismissed_pins\s+cdp/i);
    const reusedWin = await renderFrag(buildPulseWinningCtesSql({ safeWid: 2, safeFid: null, reuseHoistedIgnoredPins: true, reuseHoistedDismissedPins: true }));
    assert.equal(/ws_ignored_pins\s+AS\s+MATERIALIZED/i.test(reusedWin.sql), false);
    assert.equal(/FROM\s+campaign_dismissed_pins/i.test(reusedWin.sql), false);
    assert.match(reusedWin.sql, /FROM\s+ws_dismissed_pins\s+wdp\s+WHERE\s+wdp\.folder_id\s*=\s*ctp\.folder_id\s+AND\s+wdp\.pin_id\s*=\s*ctp\.pin_id/i);
  });

  it('projects narrow (keyword_id, pin_id) & (folder_id, pin_id) CTEs without redundant workspace_id joins when wid !== null in campaign-creators-surface-sql', () => {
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
      assert.match(
        q,
        /FROM\s+keyword_folder_items\s+kfi\s+JOIN\s+keyword_serp_positions\s+ksp\s+ON\s+ksp\.workspace_id\s*=\s*kfi\.workspace_id\s+AND\s+ksp\.keyword_id\s*=\s*kfi\.keyword_id\s+AND\s+ksp\.is_displaced\s*=\s*FALSE[\s\S]*UNION\s+ALL[\s\S]*FROM\s+keyword_folder_items\s+kfi\s+JOIN\s+keyword_serp_positions\s+ksp\s+ON\s+ksp\.workspace_id\s*=\s*kfi\.workspace_id\s+AND\s+ksp\.keyword_id\s*=\s*kfi\.keyword_id\s+AND\s+ksp\.is_displaced\s*=\s*TRUE[\s\S]*FROM\s+ws_dismissed_kw_pins\s+cdp/i
      );
      if (opts.workspaceId !== null) {
        assert.match(q, /ws_dismissed_kw_pins\s+AS\s+MATERIALIZED\s*\(\s*SELECT\s+cdp\.folder_id,\s*cdp\.pin_id\s+FROM\s+campaign_dismissed_pins\s+cdp\s+WHERE\s+cdp\.workspace_id\s*=\s*\$\d+/i, `${tag}: projects narrow (folder_id, pin_id)`);
        assert.equal(/cdp\.workspace_id\s*=\s*(?:kfi|ctp|wnp|u)\.workspace_id/i.test(q), false, `${tag}: omits redundant cdp.workspace_id anti-join col`);
        assert.equal(/kip\.workspace_id\s*=\s*ksp\.workspace_id/i.test(q), false, `${tag}: omits redundant kip.workspace_id anti-join col`);
        if (!opts.ignoredCteAlias) {
          assert.match(q, /ws_ignored_pins\s+AS\s+MATERIALIZED\s*\(\s*SELECT\s+kip\.keyword_id,\s*kip\.pin_id\s+FROM\s+keyword_ignored_pins\s+kip\s+WHERE\s+kip\.workspace_id\s*=\s*\$\d+\s*\)/i, `${tag}: projects narrow (keyword_id, pin_id)`);
        }
        assert.equal((q.match(/AND\s+ksp\.workspace_id\s*=\s*\$\d+/gi) || []).length, opts.folderId === null ? 4 : 2);
      } else {
        assert.match(q, /ws_ignored_pins\s+AS\s+MATERIALIZED\s*\(\s*SELECT\s+kip\.workspace_id,\s*kip\.keyword_id,\s*kip\.pin_id/i);
        assert.match(q, /ws_dismissed_kw_pins\s+AS\s+MATERIALIZED\s*\(\s*SELECT\s+cdp\.workspace_id,\s*cdp\.folder_id,\s*cdp\.pin_id/i);
      }
    }
  });
});

describe('236.4 Complete fci.tracking_mode Sargeability Rollout & wctp SSOT / Fill-Only / Unified enrolled_count', () => {
  it('emits bare sargeable tracking_mode = full_sweep across creator-velocity-anchor, workspace-velocity & all 4 fleet/context modules', async () => {
    const spyWithUnsafe = Object.assign(createMockSql(() => []), { unsafe: (s) => ({ __raw: s, toString: () => s }) });
    const frag1 = creatorHasFullSweepModeSql(spyWithUnsafe, 2, 'cp');
    const frag2 = creatorHasFullSweepModeSql(null, 2, 'cp');
    for (const [label, txt] of [['sql.unsafe', frag1.text || String(frag1)], ['fallback', String(frag2)]]) {
      assert.match(txt, /fci_fs\.tracking_mode\s*=\s*'full_sweep'/i, label);
      assert.equal(/LOWER\s*\(\s*COALESCE\s*\([^\)]*tracking_mode/i.test(txt), false, label);
    }

    const wsVelFrag = buildWorkspacePinAdmissionAnchorsCteSql(spyWithUnsafe, { wid: 2, includeCampaignFullSweepCreators: true });
    assert.match(wsVelFrag.text, /fci_va\.tracking_mode\s*=\s*'full_sweep'/i);
    assert.equal(/LOWER\s*\(\s*COALESCE\s*\([^\)]*tracking_mode/i.test(wsVelFrag.text), false);

    const fleetQueries = [];
    const recSql = createMockSql((q) => { fleetQueries.push(q); return []; });
    await queryConsolidateCreatorMatrix(recSql, '');
    await queryActiveCreatorsForDispatch(recSql, { workspaceId: 2 });
    await queryDispatchTelemetryCounts(recSql, { workspaceId: 2 });
    await syncPhase1ABoardsMetadataPass(recSql, [{ competitorId: 10, username: 'chef' }], { ownerLockedBoardsMeta: true, workspaceId: 2, skipJitter: true, syncBoardsMetadataFn: async () => ({ ok: true }) });
    await loadWatchlistCreatorContext(recSql, { workspaceId: null });
    await stampWatchlistCreatorSweep(recSql, { username: 'chef', workspaceId: 2, includeCampaignStamp: true });

    const fciFullSweepQueries = fleetQueries.filter((q) => /tracking_mode/i.test(q));
    assert.ok(fciFullSweepQueries.length >= 6, 'Expected >= 6 fleet/context queries inspecting fci.tracking_mode');
    for (const q of fciFullSweepQueries) {
      assert.match(q, /fci(?:_fs|_w)?\.tracking_mode\s*=\s*'full_sweep'/i);
      assert.equal(/LOWER\s*\(\s*COALESCE\s*\([^\)]*tracking_mode/i.test(q), false, `Found unsargeable LOWER(COALESCE(tracking_mode)): ${q}`);
    }
  });

  it('uses shared buildWctpOnConflictUpsertSql SSOT (fill-only folder & sticky active source on auto) and unifies quick-peek enrolled_count & TOAST guard', async () => {
    const spy = createMockSql(() => []);
    const autoFrag = buildWctpOnConflictUpsertSql(spy, { mode: 'auto' }).text;
    const manFrag = buildWctpOnConflictUpsertSql(spy, { mode: 'manual' }).text;
    assert.match(autoFrag, /COALESCE\(public\.workspace_creator_tracked_pins\.source_folder_id,\s*EXCLUDED\.source_folder_id\)/i, 'auto mode must be fill-only on source_folder_id');
    assert.match(autoFrag, /WHEN\s+public\.workspace_creator_tracked_pins\.is_active\s*=\s*TRUE\s+THEN\s+public\.workspace_creator_tracked_pins\.enrollment_source/i, 'auto mode must preserve active enrollment_source unless upgrading to manual_filter');
    assert.match(manFrag, /enrollment_source\s*=\s*EXCLUDED\.enrollment_source/i);

    // 1. autoEnrollCreatorTrackedPinsBatch -> mode: 'auto'
    const autoSql = createMockSql((q) => (/FROM public\.competitor_profiles/i.test(q) ? [{ id: 10, username_lower: 'baker' }] : []));
    await autoEnrollCreatorTrackedPinsBatch(autoSql, { workspaceId: 2, enrollmentSource: 'auto_serp', sourceFolderId: 7, items: [{ pin_id: '236400000001', creator_username: 'baker' }] });
    const autoIns = autoSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.ok(autoIns.includes(autoFrag), 'autoEnrollCreatorTrackedPinsBatch must emit shared auto SSOT clause');

    // 2. enrollCreatorTrackedPinsByIds -> mode: 'manual'
    const idsSql = createMockSql((q) => (/SELECT DISTINCT ump\.pin_id|WITH visible_pins/i.test(q) ? [{ pin_id: '236400000002' }] : []));
    await enrollCreatorTrackedPinsByIds(idsSql, { workspaceId: 2, competitorId: 10, pinIds: ['236400000002'], enrollmentSource: 'manual_filter', sourceFolderId: 7 });
    const idsIns = idsSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.ok(idsIns.includes(manFrag), 'enrollCreatorTrackedPinsByIds must emit shared manual SSOT clause');

    // 3. handleQuickPeekPinTrack -> mode: 'manual', RETURNING pin_id (1 fresh / 0 no-op), explicit domain_official_username, OFFSET 0 TOAST guard & UMP WHERE guard
    let qpWctpReturn = [{ pin_id: '236400000003' }];
    const qpSql = createMockSql((q) => {
      if (/is_active_in_ws/i.test(q)) return [{ id: 10, username: 'baker', website_url: 'https://baker.com', profile_status: 'active', deleted_at: null, metadata: {}, is_active_in_ws: true }];
      if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) return qpWctpReturn;
      return [];
    });
    const freshOut = await handleQuickPeekPinTrack(qpSql, {
      workspaceId: 2, competitorId: 10, pinId: '236400000003', action: 'enroll', sourceFolderId: 7,
      fetchPinsBatchFromPidgetsFn: async () => new Map([['236400000003', {
        pin_id: '236400000003', creator_username: 'baker', pinner: { username: 'baker' }, title: 'Bun', save_count: 20,
        domain_official_user: { username: '@Bake_Official' }
      }]])
    });
    assert.deepEqual([freshOut.enrolled_count, freshOut.pin_ids, freshOut.is_tracked_daily], [1, ['236400000003'], true]);
    const qpWctp = qpSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.ok(qpWctp.includes(manFrag) && /RETURNING\s+pin_id/i.test(qpWctp), 'quick-peek wctp must use shared SSOT + RETURNING pin_id');
    const qpUmpCall = qpSql.calls.find((c) => /INSERT INTO public\.universal_master_pins/i.test(c.sql));
    assert.match(qpUmpCall.sql, /updated_at,\s*domain_official_username\s*\)/i, 'quick-peek INSERT must include domain_official_username');
    assert.equal(qpUmpCall.values[21], 'bake_official', 'quick-peek INSERT must bind canonical domain_official_username');
    assert.match(qpUmpCall.sql, SINGLE_EVAL_TOAST_RE, 'quick-peek ON CONFLICT must use single-eval OFFSET 0 TOAST guard');
    assert.match(qpUmpCall.sql, /WHERE\s*\([\s\S]*public\.universal_master_pins\.last_scraped_at\s*<=\s*NOW\(\)\s*-\s*INTERVAL\s*'15 minutes'/i, 'quick-peek ON CONFLICT must guard no-op conflicts with WHERE');

    qpWctpReturn = [];
    const noopOut = await handleQuickPeekPinTrack(qpSql, {
      workspaceId: 2, competitorId: 10, pinId: '236400000003', action: 'enroll', sourceFolderId: 7,
      fetchPinsBatchFromPidgetsFn: async () => new Map([['236400000003', { pin_id: '236400000003', creator_username: 'baker', pinner: { username: 'baker' }, title: 'Bun', save_count: 20 }]])
    });
    assert.deepEqual([noopOut.enrolled_count, noopOut.pin_ids, noopOut.is_tracked_daily], [0, [], true], 'Idempotent no-op quick-peek re-enroll returns enrolled_count: 0 aligned with all wctp sites');

    // 4. bulkEnrollTrackedPins mode='filter' -> mode: 'manual'
    const filtSql = createMockSql((q) => (/FROM (?:public\.)?competitor_profiles/i.test(q) ? [{ id: 10, username: 'baker', has_full_sweep: true }] : []));
    await bulkEnrollTrackedPins(filtSql, { workspaceId: 2, competitorId: 10, mode: 'filter', sourceFolderId: 7 });
    const filtIns = filtSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql))?.sql || '';
    assert.ok(filtIns.includes(manFrag), 'bulkEnrollTrackedPins(mode=filter) must emit shared manual SSOT clause');
  });
});
