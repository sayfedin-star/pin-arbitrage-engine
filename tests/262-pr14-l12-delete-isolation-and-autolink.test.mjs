/**
 * tests/262-pr14-l12-delete-isolation-and-autolink.test.mjs
 *
 * PR-14 Pillar C Offline Behavioral & SQL-Contract Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. L12: 15-table `other_ws_links` cross-workspace destructive guard (`ANY(ARRAY(SELECT id FROM workspaces WHERE id <> ...))`
 *     on `ksdh` & `nrc`, `0` `cdp`/`kip` tombstones, `0` redundant `cgn_s`/`cs_self` in `seed-ownership-sql.mjs`).
 *  2. L12: `deletePinAtomicallyInWorkspace` clears `top_pin_id`/`top_pin_title`/`top_pin_image` & `kpph.resolved_pin_id`,
 *     omits 4th dead `ksdh` delete + post-`CASCADE` deletes + tombstone deletes, and returns tenant-blind HTTP DELETE wire.
 *  3. L13: `277x` Zero-DDL Autolink SQL (`ksp.is_displaced = FALSE`, deduplicated `surface_folder_pins`, raw UNNEST lateral,
 *     materialized `non_biz_handles`, `tc_nb.filter_key = ANY(...)` PK lookup in `linkSpecificCreatorsToEligibleFoldersSql`).
 *  4. L13: Tightened `useKwFilter` edge cases & SERP-only `consolidateGlobalBroadcast` target/intake coverage.
 *  5. L13: Migration 018 ascending lock order / `0` `CREATE INDEX`, concurrent hygiene `idx_wk_top_pin_ws` + retired drops,
 *     `RETIRED_SYMBOL_REGISTRY`, `auto_trigger_enabled` 400/evaluator locks, and `analyzeExplainPlan` `InitPlan` detection.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { assertPinSoleOwnerForDestructiveOp } from '../src/modules/workspaces/pin-admission-sql.mjs';
import { otherWorkspaceCrawledGraphCandidateLinksSql } from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { deletePinAtomicallyInWorkspace } from '../src/routes/pins-helpers.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../src/modules/workspaces/campaign-scope-sql.mjs';
import { assertWorkspaceSettingsPatchBounds } from '../src/modules/workspaces/settings-helpers.mjs';
import {
  buildEligibleAutolinkCtesSqlForTest,
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { runPostMigrationDataHygiene } from '../scripts/lib/migrate-data-hygiene.mjs';
import { getRetiredSymbolRegistryForTest } from '../scripts/lib/dag-retired-symbols.mjs';
import { evaluateWorkspaceSettingsPayload } from '../scripts/lib/verify-live-evaluators.mjs';
import { splitSqlStatements, validateMigrationContent } from '../scripts/migrate.mjs';
import { analyzeExplainPlan } from './pg16/helpers/pg16-bench-utils.mjs';
import {
  TEST_API_KEY,
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  loadMigrationBytes,
  makeTestApp
} from './helpers/mock-harness.mjs';

const PIN_ID = '900000001412';

describe('262.1 L12 — Clean-Break 15-Table other_ws_links Cross-Workspace Destructive Guard', () => {
  it('covers all 15 active/historical branches with leading-WS ksdh/nrc seeks and 0 cdp/kip/cgn_s/cs_self bloat', async () => {
    const sql = createMockSql((q) => (/WITH caller_links AS/i.test(q) ? [{ owned: true, other_workspace_count: 2 }] : []));

    const guard = await assertPinSoleOwnerForDestructiveOp(sql, PIN_ID, 1);
    assert.deepEqual(guard, { owned: true, otherWorkspaceCount: 2, isSoleOwner: false });
    assert.equal(sql.calls.length, 2, 'Must run FOR UPDATE lock followed by sole-owner CTE query');
    assert.match(sql.calls[0].sql, /SELECT pin_id FROM universal_master_pins WHERE pin_id = \$1 FOR UPDATE/i);

    const otherBlock = sql.calls[1].sql.slice(sql.calls[1].sql.indexOf('other_ws_links(wid) AS'));
    assert.ok(otherBlock.length > 0, 'Expected other_ws_links(wid) CTE');

    const requiredBranches = [
      ['1. campaign_tracked_pins', /FROM campaign_tracked_pins ctp WHERE ctp\.pin_id = \$\d+ AND ctp\.workspace_id <> \$\d+/i],
      ['2. workspace_watchlist(pin)', /FROM workspace_watchlist ww WHERE ww\.entity_type = 'pin' AND ww\.entity_key = \$\d+ AND ww\.workspace_id <> \$\d+/i],
      ['3. workspace_newborn_pins', /FROM workspace_newborn_pins wnp WHERE wnp\.pin_id = \$\d+ AND wnp\.workspace_id <> \$\d+/i],
      ['4. workspace_creator_tracked_pins', /FROM workspace_creator_tracked_pins wctp WHERE wctp\.pin_id = \$\d+ AND wctp\.workspace_id <> \$\d+/i],
      ['5. keyword_serp_positions (unfiltered)', /FROM keyword_serp_positions ksp\s+WHERE ksp\.pin_id = \$\d+ AND ksp\.workspace_id <> \$\d+\s+UNION/i],
      ['6. competitor_board_pins via workspace_watchlist(creator)', /FROM competitor_board_pins cbp_o[\s\S]*JOIN workspace_watchlist ww_o[\s\S]*ww_o\.entity_type = 'creator'[\s\S]*ww_o\.workspace_id <> \$\d+/i],
      ['7. competitor_board_pins via folder_competitor_items', /FROM competitor_board_pins cbp_fo[\s\S]*JOIN folder_competitor_items fci_o[\s\S]*fci_o\.workspace_id <> \$\d+/i],
      ['8. campaign_pin_graph_seeds (un-gated on status)', /FROM campaign_pin_graph_seeds cpgs WHERE cpgs\.seed_pin_id = \$\d+ AND cpgs\.workspace_id <> \$\d+\s+UNION/i],
      ['9. keyword_expansions', /FROM keyword_expansions ke WHERE ke\.seed_pin_id = \$\d+ AND ke\.workspace_id <> \$\d+/i],
      ['10. keyword_serp_daily_history (leading WS ANY)', /FROM keyword_serp_daily_history ksdh WHERE ksdh\.workspace_id = ANY\(ARRAY\(SELECT id FROM (?:public\.)?workspaces WHERE id <> \$\d+\)\) AND ksdh\.pin_id = \$\d+/i],
      ['11. keyword_serp_promoted_pins', /FROM keyword_serp_promoted_pins kspp WHERE kspp\.pin_id = \$\d+ AND kspp\.workspace_id <> \$\d+/i],
      ['12. newborn_run_candidates (leading WS ANY)', /FROM newborn_run_candidates nrc WHERE nrc\.workspace_id = ANY\(ARRAY\(SELECT id FROM (?:public\.)?workspaces WHERE id <> \$\d+\)\) AND nrc\.pin_id = \$\d+/i],
      ['13. workspace_keywords.top_pin_id', /FROM workspace_keywords wk WHERE wk\.top_pin_id = \$\d+ AND wk\.workspace_id <> \$\d+/i],
      ['14a. keyword_popular_pins_history via workspace_keywords', /FROM keyword_popular_pins_history kpph_w\s+JOIN workspace_keywords wk_p ON wk_p\.keyword_id = kpph_w\.keyword_id\s+WHERE kpph_w\.resolved_pin_id = \$\d+ AND wk_p\.workspace_id <> \$\d+/i],
      ['14b. keyword_popular_pins_history via keyword_folder_items', /FROM keyword_popular_pins_history kpph_f\s+JOIN keyword_folder_items kfi_p ON kfi_p\.keyword_id = kpph_f\.keyword_id\s+WHERE kpph_f\.resolved_pin_id = \$\d+ AND kfi_p\.workspace_id <> \$\d+/i],
      ['15. candidate_graph_nodes.candidate_pin_id (crawled cpgs lock)', /FROM candidate_graph_nodes cgn\s+JOIN campaign_pin_graph_seeds cpgs ON cpgs\.seed_pin_id = cgn\.seed_pin_id\s+WHERE cgn\.candidate_pin_id = \$\d+ AND cpgs\.workspace_id <> \$\d+\s+AND \(cpgs\.status = 'crawled' OR cpgs\.last_crawled_at IS NOT NULL\)/i]
    ];
    for (const [label, re] of requiredBranches) {
      assert.match(otherBlock, re, `other_ws_links missing required branch: ${label}`);
    }

    for (const [label, re] of [
      ['campaign_dismissed_pins', /\bcampaign_dismissed_pins\b/i],
      ['keyword_ignored_pins', /\bkeyword_ignored_pins\b/i],
      ['cgn_s redundant branch', /\bcgn_s\b/i],
      ['cs_self redundant branch', /\bcs_self\b/i],
      ['is_paused = FALSE', /is_paused\s*=\s*FALSE/i],
      ['is_active = TRUE', /is_active\s*=\s*TRUE/i],
      ['sweep_mode = full_sweep', /sweep_mode\s*=\s*'full_sweep'/i],
      ['tracking_mode = full_sweep', /tracking_mode\s*=\s*'full_sweep'/i],
      ['stage <> discarded', /stage\s*<>\s*'discarded'/i],
      ['competitor_seed_pins', /\bcompetitor_seed_pins\b/i],
      ['pins_daily_metrics', /\bpins_daily_metrics\b/i],
      ['phase1b_work_batches', /\bphase1b_work_batches\b/i]
    ]) {
      assert.equal(re.test(otherBlock), false, `other_ws_links must have 0 occurrences of ${label}`);
    }

    const frag = otherWorkspaceCrawledGraphCandidateLinksSql(sql, 2, PIN_ID);
    assert.equal(/\bcgn_s\b|\bcs_self\b/i.test(frag.text), false, 'seed-ownership-sql must omit redundant cgn_s/cs_self branches');
    assert.match(frag.text, /cgn\.candidate_pin_id = \$\d+/i);
    await assert.rejects(() => assertPinSoleOwnerForDestructiveOp(sql, '', 1), (e) => e?.status === 400);
    const unownedSql = createMockSql((q) => (/WITH caller_links AS/i.test(q) ? [{ owned: false, other_workspace_count: 1 }] : []));
    await assert.rejects(() => assertPinSoleOwnerForDestructiveOp(unownedSql, PIN_ID, 2), (e) => e?.status === 404);
  });
});

describe('262.2 L12 — Pointer Clears, Sole-Owner Purge, Zero Dead/Post-CASCADE Deletes & Tenant-Blind Wire', () => {
  it('clears top_pin_title/image & kpph.resolved_pin_id, omits 4th dead ksdh delete, preserves tombstones & returns tenant-blind HTTP wire', async () => {
    const runDelete = async (otherWsCount) => {
      const sql = createMockSql((q) => (/WITH caller_links AS/i.test(q) ? [{ owned: true, other_workspace_count: otherWsCount }] : []));
      return { out: await deletePinAtomicallyInWorkspace(sql, PIN_ID, 2), calls: sql.calls };
    };

    const wkClearRe = /UPDATE workspace_keywords SET top_pin_id = NULL, top_pin_title = NULL, top_pin_image = NULL, updated_at = NOW\(\) WHERE workspace_id = \$1 AND top_pin_id = \$2/i;
    const keClearRe = /UPDATE keyword_expansions SET seed_pin_id = NULL WHERE workspace_id = \$1 AND seed_pin_id = \$2/i;
    const kpphClearRe = /UPDATE keyword_popular_pins_history SET resolved_pin_id = NULL WHERE resolved_pin_id = \$1/i;

    // A. Shared pin unlink (isSoleOwner = false)
    const shared = await runDelete(1);
    assert.equal(shared.out.isSoleOwner, false);
    assert.ok(shared.calls.every((c) => c.inTx === true), 'All unlink queries must run inside runInTx');
    assert.deepEqual(shared.calls.find((c) => wkClearRe.test(c.sql))?.values, [2, PIN_ID]);
    assert.deepEqual(shared.calls.find((c) => keClearRe.test(c.sql))?.values, [2, PIN_ID]);
    assert.equal(shared.calls.filter((c) => /DELETE FROM keyword_serp_daily_history\b/i.test(c.sql)).length, 1);
    for (const forbidden of [
      /DELETE FROM universal_master_pins\b/i,
      /DELETE FROM candidate_graph_nodes\b/i,
      /DELETE FROM cluster_seeds\b/i,
      /DELETE FROM keyword_serp_daily_history[\s\S]*ANY\(ARRAY/i,
      kpphClearRe,
      /DELETE FROM pins_daily_metrics\b/i,
      /DELETE FROM competitor_board_pins\b/i,
      /DELETE FROM keyword_serp_positions WHERE pin_id =/i,
      /DELETE FROM (?:public\.)?(?:keyword_ignored_pins|campaign_dismissed_pins)\b/i
    ]) {
      assert.equal(shared.calls.some((c) => forbidden.test(c.sql)), false, `Shared unlink must never execute ${forbidden}`);
    }

    // B. Sole-owner purge (isSoleOwner = true)
    const sole = await runDelete(0);
    assert.equal(sole.out.isSoleOwner, true);
    const wkIdx = sole.calls.findIndex((c) => wkClearRe.test(c.sql));
    const keIdx = sole.calls.findIndex((c) => keClearRe.test(c.sql));
    const umpIdx = sole.calls.findIndex((c) => /DELETE FROM universal_master_pins WHERE pin_id = \$1/i.test(c.sql));
    assert.ok(wkIdx >= 0 && keIdx > wkIdx && umpIdx > keIdx, 'Caller pointer clears must execute BEFORE universal_master_pins purge');
    assert.equal(sole.calls.filter((c) => /DELETE FROM keyword_serp_daily_history\b/i.test(c.sql)).length, 1, 'Sole-owner purge must omit 4th dead cross-WS ksdh delete');
    assert.ok(sole.calls.some((c) => kpphClearRe.test(c.sql)), 'Sole-owner purge must clear kpph.resolved_pin_id');
    assert.ok(sole.calls.some((c) => /DELETE FROM candidate_graph_nodes WHERE candidate_pin_id = \$1 OR seed_pin_id = \$2/i.test(c.sql)));
    assert.ok(sole.calls.some((c) => /DELETE FROM cluster_seeds WHERE pin_id = \$1/i.test(c.sql)));
    for (const forbidden of [
      /DELETE FROM keyword_serp_daily_history[\s\S]*ANY\(ARRAY/i,
      /DELETE FROM pins_daily_metrics\b/i,
      /DELETE FROM competitor_board_pins\b/i,
      /DELETE FROM keyword_serp_positions WHERE pin_id =/i,
      /DELETE FROM (?:public\.)?(?:keyword_ignored_pins|campaign_dismissed_pins)\b/i
    ]) {
      assert.equal(sole.calls.some((c) => forbidden.test(c.sql)), false, `Sole-owner purge must omit ${forbidden}`);
    }

    // C. Tenant-blind HTTP DELETE /api/pins/:pin_id wire response (0 purged / unlinked_only oracle keys)
    let mockOtherCount = 1;
    const httpSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: mockOtherCount }];
      return [];
    });
    const app = makeTestApp({ sql: httpSql });
    try {
      const rShared = await app.inject({ method: 'DELETE', url: `/api/pins/${PIN_ID}`, headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' } });
      assert.equal(rShared.statusCode, 200);
      assert.deepEqual(rShared.json(), { success: true, deleted: true, pin_id: PIN_ID });
      assert.equal('purged' in rShared.json() || 'unlinked_only' in rShared.json(), false);
      httpSql.calls.length = 0;

      mockOtherCount = 0;
      const rSole = await app.inject({ method: 'DELETE', url: `/api/pins/${PIN_ID}`, headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' } });
      assert.equal(rSole.statusCode, 200);
      assert.deepEqual(rSole.json(), { success: true, deleted: true, pin_id: PIN_ID });
      assert.equal('purged' in rSole.json() || 'unlinked_only' in rSole.json(), false);
      assert.ok(httpSql.calls.some((c) => wkClearRe.test(c.sql)));
      assert.ok(httpSql.calls.some((c) => kpphClearRe.test(c.sql)));
      assert.equal(httpSql.calls.some((c) => /DELETE FROM keyword_serp_daily_history[\s\S]*ANY\(ARRAY/i.test(c.sql)), false);
      assert.equal(httpSql.calls.some((c) => /DELETE FROM (?:pins_daily_metrics|competitor_board_pins|keyword_ignored_pins|campaign_dismissed_pins)\b/i.test(c.sql)), false);
    } finally {
      await app.close();
    }
  });
});

describe('262.3 L13 — Zero-DDL Autolink SQL & trends_cache_pkey Point Lookup in linkSpecificCreatorsToEligibleFoldersSql', () => {
  it('emits ksp.is_displaced = FALSE, deduplicated surface_folder_pins, raw UNNEST lateral & tc_nb.filter_key = ANY(...) PK lookup', async () => {
    const spy = createMockSql(() => []);
    const fiveSurf = buildCampaignFiveSurfacePinsSql(spy, { foldersCteAlias: 'eligible_folders' });
    assert.match(fiveSurf.text, /ksp\.is_displaced = FALSE/i);
    assert.equal(/ksp\.is_displaced IS FALSE/i.test(fiveSurf.text), false);

    const ctesFrag = buildEligibleAutolinkCtesSqlForTest(spy, { workspaceId: 2, folderId: 14 });
    const drySql = createMockSql(() => [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }]);
    const dryRes = await linkEligibleCampaignCreatorsToFoldersSql(drySql, { workspaceId: 2, folderId: 14, dryRun: true });
    assert.deepEqual(dryRes, { linked: 0, candidates: 1, folder_ids: [14], dry_run: true });

    for (const [label, text, vals] of [
      ['buildEligibleAutolinkCtesSqlForTest', ctesFrag.text, ctesFrag.values],
      ['linkEligibleCampaignCreatorsToFoldersSql(dryRun)', drySql.calls[0].sql, drySql.calls[0].values]
    ]) {
      assert.match(text, /ksp\.is_displaced = FALSE/i, label);
      assert.match(text, /surface_folder_pins AS MATERIALIZED \(\s*SELECT DISTINCT raw_sp\.folder_id, raw_sp\.workspace_id, raw_sp\.pin_id\s+FROM \(/i, label);
      assert.match(text, /CROSS JOIN LATERAL UNNEST\(ARRAY\[ump\.creator_username, ump\.origin_creator_username, ump\.pinner_username, ump\.domain_official_username\]\) AS h\(raw_username\)/i, label);
      assert.match(text, /non_biz_handles AS MATERIALIZED \(\s*SELECT tc_nb\.filter_key AS username\s+FROM trends_cache tc_nb\s+WHERE tc_nb\.cache_kind = \$\d+\s+AND tc_nb\.country = \$\d+\s+AND tc_nb\.expires_at > NOW\(\)\s*\)/i, label);
      assert.match(text, /LEFT JOIN non_biz_handles nbh ON nbh\.username = cp\.username/i, label);
      assert.equal(/EXISTS\s*\(\s*SELECT 1 FROM trends_cache\b/i.test(text), false, label);
      assert.equal(vals.includes('creator_non_business') && vals.includes('GL'), true, label);
    }

    const specSql = createMockSql((q) => {
      if (/SELECT DISTINCT ef\.workspace_id/i.test(q)) return [{ workspace_id: 2 }];
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ id: 1 }];
      return [];
    });
    const linked = await linkSpecificCreatorsToEligibleFoldersSql(specSql, [{ competitor_id: 77, username: '@Origin_Chef' }]);
    assert.equal(linked, 1);
    const insCall = specSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.ok(insCall);
    assert.match(
      insCall.sql,
      /non_biz_handles AS MATERIALIZED \(\s*SELECT tc_nb\.filter_key AS username\s+FROM trends_cache tc_nb\s+WHERE tc_nb\.cache_kind = \$\d+\s+AND tc_nb\.country = \$\d+\s+AND tc_nb\.filter_key = ANY\(\$\d+::text\[\]\)\s+AND tc_nb\.expires_at > NOW\(\)\s*\)/i,
      'linkSpecificCreatorsToEligibleFoldersSql must push tc_nb.filter_key = ANY($...::text[]) for trends_cache_pkey point lookup'
    );
    assert.ok(insCall.values.some((v) => Array.isArray(v) && v.length === 1 && v[0] === 'origin_chef'));
    assert.equal(/EXISTS\s*\(\s*SELECT 1 FROM trends_cache\b/i.test(insCall.sql), false);
  });
});

describe('262.4 L13 — Tightened useKwFilter Edge Cases & SERP-Only consolidateGlobalBroadcast', () => {
  const makeConsolidateSql = ({ broadcastIds = [11, 12], singleKw = { id: 41, keyword: 'linen curtain' }, folderKws = [{ id: 51, keyword: 'matcha bowl', is_active: true }] } = {}) =>
    createMockSql((q) => {
      if (/FROM keyword_folders WHERE id =/i.test(q)) return [{ id: 14, name: 'F14', description: '', workspace_id: 2 }];
      if (/COUNT\(DISTINCT ksp\.pin_id\)::int as pin_count/i.test(q)) return folderKws.map((k) => ({ ...k, category: 'Home', last_crawled_at: '2026-12-28T00:00:00Z', pin_count: 5 }));
      if (/AS total_unique_pins/i.test(q)) return [{ total_unique_pins: 5, active_pins: 5, displaced_vault: 0, tracked_only_pins: 0, dead_pins: 0, total_catalog_saves: 100 }];
      if (/AS target_pin_count[\s\S]*FROM tracked_keywords tk/i.test(q)) {
        return broadcastIds.map((id) => ({ id, keyword: `kw_${id}`, category: 'Home', target_pin_count: 25, last_crawled_at: '2026-12-28T00:00:00Z', total_inspected_pins: 10 }));
      }
      if (/FROM tracked_keywords tk\s+WHERE LOWER\(tk\.keyword\) =/i.test(q)) {
        return [{ ...singleKw, category: 'Home', updated_at: '2026-12-28T00:00:00Z', last_crawled_at: '2026-12-28T00:00:00Z' }];
      }
      if (/AS active_count/i.test(q)) return [{ active_count: 5, total_active_saves: 500, total_active_repins: 50 }];
      if (/AS displaced_vault/i.test(q)) return [{ displaced_vault: 1 }];
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id, cl\.competitor_id, cl\.username/i.test(q)) {
        return [{ folder_id: 14, workspace_id: 2, competitor_id: 91, username: 'linen_maker', custom_label: 'SERP Auto • F14' }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }];
      return [];
    });

  it('handles every useKwFilter edge case cleanly and allows SERP-only campaigns in targeted/intake consolidateGlobalBroadcast', async () => {
    const cases = [
      ['global wildcard', { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', WORKSPACE_ID: 'all', STAGE1B_RESULT: 'skipped' }, false, null],
      ['delimiter-only TARGET_KEYWORD', { MODE: 'keyword_sweep', TARGET_KEYWORD: ', , ', WORKSPACE_ID: '2', STAGE1B_RESULT: 'skipped' }, false, null],
      ['pin_partition with empty TARGET_KEYWORD', { MODE: 'pin_partition', TARGET_KEYWORD: '', WORKSPACE_ID: '2', STAGE1B_RESULT: 'skipped' }, false, null],
      ['folder_pin_partition + INTAKE_BATCH_ID omits kw filter', { MODE: 'folder_pin_partition', FOLDER_ID: '14', WORKSPACE_ID: '2', INTAKE_BATCH_ID: 'intake_ws_2_b1', STAGE1B_RESULT: 'skipped' }, false, null],
      ['folder_pin_partition + explicit TARGET_KEYWORD forwards kwIds', { MODE: 'folder_pin_partition', FOLDER_ID: '14', WORKSPACE_ID: '2', TARGET_KEYWORD: 'matcha bowl', STAGE1B_RESULT: 'skipped' }, true, [51]],
      ['scoped CSV keyword_sweep forwards kwIds', { MODE: 'keyword_sweep', TARGET_KEYWORD: 'matcha bowl, ceramic mug', WORKSPACE_ID: '2', STAGE1B_RESULT: 'skipped' }, true, [11, 12]],
      ['intake-batch keyword_sweep forwards kwIds', { MODE: 'keyword_sweep', WORKSPACE_ID: '2', INTAKE_BATCH_ID: 'intake_ws_2_batch01', STAGE1B_RESULT: 'skipped' }, true, [11, 12]],
      ['single-keyword pin_partition forwards kwIds', { MODE: 'pin_partition', TARGET_KEYWORD: 'linen curtain', WORKSPACE_ID: '2', STAGE1B_RESULT: 'skipped' }, true, [41]]
    ];
    for (const [label, env, expectKwFilter, expectedIds] of cases) {
      const s = makeConsolidateSql();
      const out = await runKeywordFleetConsolidate({ sql: s, env });
      assert.equal(out.skipped, false, label);
      const linkCall = s.calls.find((c) => /SELECT DISTINCT cl\.folder_id, cl\.workspace_id, cl\.competitor_id, cl\.username/i.test(c.sql));
      assert.ok(linkCall, `${label}: expected autolink query`);
      assert.equal(/kfi_scope\.keyword_id = ANY/i.test(linkCall.sql), expectKwFilter, `${label}: kfi_scope keywordIds filter mismatch`);
      if (expectedIds) {
        assert.ok(linkCall.values.some((v) => Array.isArray(v) && v.length === expectedIds.length && expectedIds.every((id, i) => v[i] === id)), `${label}: expected ${JSON.stringify(expectedIds)}`);
      }
      if (label === 'scoped CSV keyword_sweep forwards kwIds') {
        const bcCall = s.calls.find((c) => /AS target_pin_count[\s\S]*FROM tracked_keywords tk/i.test(c.sql));
        assert.match(bcCall.sql, /\(\(\(\$\d+::boolean = TRUE OR \$\d+::boolean = TRUE\) AND \(COALESCE\(kf_a\.serp_crawl_enabled, TRUE\) = TRUE\)\) OR /i);
        assert.equal(/kf_a\.is_paused/i.test(bcCall.sql), false);
      }
    }
  });
});

describe('262.5 L13 — Mig-018 Lock Order, Concurrent Hygiene, Retired Symbols, Settings Guards & InitPlan Detection', () => {
  it('verifies Mig-018 ascending lock order / 0 CREATE INDEX, hygiene drops+idx_wk_top_pin_ws, auto_trigger_enabled 400 & InitPlan detection', async () => {
    // 1. Migration 018 ascending lock order & 0 CREATE INDEX / 0 CRLF / 0 BOM
    const raw018 = await loadMigrationBytes('018_dead_strikes_hot_indexes_and_schema_hygiene.sql');
    assert.equal(raw018.filter((b) => b === 13).length, 0, '018 must have 0 CR bytes');
    assert.equal(raw018[0] === 0xef && raw018[1] === 0xbb && raw018[2] === 0xbf, false, '018 must have 0 BOM');
    const txt018 = raw018.toString('utf8');
    const val018 = validateMigrationContent({ version: '018', filename: '018_dead_strikes_hot_indexes_and_schema_hygiene.sql', numericPrefix: 18 }, txt018);
    assert.deepEqual([val018.valid, val018.hasConcurrently], [true, false]);
    const stmts018 = splitSqlStatements(txt018.replace(/^\s*--.*$/gm, ''));
    const body018 = stmts018.join('\n');
    assert.equal(/\bCREATE\s+INDEX\b/i.test(body018), false, '018 must contain 0 CREATE INDEX statements');
    assert.equal(/\btoast\./i.test(body018), false, '018 must contain 0 toast.* clauses');
    const lastAvIdx = stmts018.findLastIndex((s) => /autovacuum_vacuum_scale_factor\s*=\s*0\.02/i.test(s));
    const firstCpIdx = stmts018.findIndex((s) => /ALTER\s+TABLE\s+public\.competitor_profiles\s+ADD\s+COLUMN/i.test(s));
    const chkIdx = stmts018.findIndex((s) => /NOT\s+VALID[\s\S]*NOT\s+convalidated[\s\S]*VALIDATE\s+CONSTRAINT\s+chk_cp_dead_strike_count/i.test(s));
    const pgrIdx = stmts018.findIndex((s) => /DO\s+\$mig018_pgr\$/i.test(s));
    const dropTblIdx = stmts018.findIndex((s) => /DROP\s+TABLE\s+IF\s+EXISTS\s+public\.competitor_seed_pins/i.test(s));
    assert.ok(lastAvIdx === 6 && firstCpIdx === 7 && chkIdx > firstCpIdx && pgrIdx > chkIdx && dropTblIdx === stmts018.length - 1, '018 statements must follow strict ascending lock order');

    // 2. Concurrent post-migration hygiene: drops both retired Mig-018 indexes + creates idx_wk_top_pin_ws (0 DDL on empty probe)
    const emptySql = createMockSql(() => []);
    assert.deepEqual(await runPostMigrationDataHygiene(emptySql), { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [], createdIndexes: [] });
    assert.equal(emptySql.calls.length, 1);

    const hygSql = createMockSql((q) => (/to_regclass/i.test(q) ? [{ has_wnp: false, has_fss: false, has_idx_pdm_pin_date_desc_cov: true, has_idx_ksp_ws_active_pin: true, needs_idx_wk_top_pin_ws: true }] : []));
    const hygOut = await runPostMigrationDataHygiene(hygSql);
    assert.deepEqual(hygOut.droppedDeadIndexes, ['public.idx_pdm_pin_date_desc_cov', 'public.idx_ksp_ws_active_pin']);
    assert.deepEqual(hygOut.createdIndexes, ['public.idx_wk_top_pin_ws']);
    assert.ok(hygSql.calls.some((c) => /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wk_top_pin_ws\s+ON public\.workspace_keywords \(top_pin_id, workspace_id\)\s+WHERE top_pin_id IS NOT NULL/i.test(c.sql)));

    const txCalls = [];
    const txMock = async (s) => { const q = s.join(''); txCalls.push(q); return /to_regclass/i.test(q) ? [{ has_wnp: false, has_fss: false, has_idx_pdm_pin_date_desc_cov: true, needs_idx_wk_top_pin_ws: true }] : []; };
    txMock.savepoint = async () => {};
    const txOut = await runPostMigrationDataHygiene(txMock);
    assert.deepEqual([txOut.droppedDeadIndexes, txOut.createdIndexes], [['public.idx_pdm_pin_date_desc_cov'], ['public.idx_wk_top_pin_ws']]);
    assert.equal(txCalls.some((q) => /CONCURRENTLY/i.test(q)), false);

    // 3. Retired symbols registry + auto_trigger_enabled 400 & live evaluator lock
    const regNames = new Set(getRetiredSymbolRegistryForTest().map((r) => r.symbol));
    for (const sym of ['payload_budget', 'idx_pdm_pin_date_desc_cov', 'idx_ksp_ws_active_pin']) assert.equal(regNames.has(sym), true, `Missing ${sym}`);
    assert.throws(() => assertWorkspaceSettingsPatchBounds({ pin_graph_rules: { auto_trigger_enabled: true } }), (e) => e?.status === 400 && /auto_trigger_enabled/.test(e.message));
    const evalBad = evaluateWorkspaceSettingsPayload({ success: true, workspace_id: 1, settings: { min_repin_count: 1500, default_serp_top_n: 25, pin_graph_rules: { auto_trigger_enabled: false } } });
    assert.deepEqual([evalBad.pass, evalBad.hasRetiredKeys], [false, true]);

    // 4. analyzeExplainPlan catches both correlated SubPlan AND non-CTE InitPlan (ignoring materialized CTEs)
    const an = analyzeExplainPlan([{
      'QUERY PLAN': [{
        'Execution Time': 1.2,
        Plan: {
          'Node Type': 'Hash Join', 'Shared Hit Blocks': 10, 'Shared Read Blocks': 0,
          Plans: [
            { 'Node Type': 'Seq Scan', 'Relation Name': 'trends_cache', 'Parent Relationship': 'InitPlan', 'Subplan Name': 'InitPlan 1 (returns $0)' },
            { 'Node Type': 'Index Scan', 'Parent Relationship': 'SubPlan', 'Subplan Name': 'SubPlan 2' },
            { 'Node Type': 'Hash', 'Parent Relationship': 'InitPlan', 'Subplan Name': 'CTE non_biz_handles' }
          ]
        }
      }]
    }]);
    assert.equal(an.subPlanCount, 2, 'Must count both InitPlan 1 and SubPlan 2 while excluding CTE non_biz_handles');
    assert.deepEqual(an.seqScanRelations, ['trends_cache']);
  });
});
