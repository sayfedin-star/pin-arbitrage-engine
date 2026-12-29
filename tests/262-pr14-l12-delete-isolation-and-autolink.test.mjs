/**
 * tests/262-pr14-l12-delete-isolation-and-autolink.test.mjs
 *
 * PR-14 Pillar C Offline Behavioral & SQL-Contract Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. L12: Complete 17-table `other_ws_links` cross-workspace destructive guard + regex/lock invariants.
 *  2. L12: `deletePinAtomicallyInWorkspace` caller pointer clears (`workspace_keywords`, `keyword_expansions`),
 *     0 post-`CASCADE` deletes (`pins_daily_metrics`, `competitor_board_pins`, unscoped `keyword_serp_positions`),
 *     0 tombstone deletes (`keyword_ignored_pins`, `campaign_dismissed_pins`), and HTTP DELETE parity.
 *  3. L13 Part 2: `277x` Zero-DDL Autolink SQL (`ksp.is_displaced = FALSE`, deduplicated `surface_folder_pins`,
 *     `buildPinCreatorRawHandlesLateralSql`, materialized `non_biz_handles` anti-join, 0 correlated `trends_cache`
 *     `EXISTS` subqueries across both `buildEligibleAutolinkCtesSqlForTest` and `linkSpecificCreatorsToEligibleFoldersSql`).
 *  4. L13 Part 2: `runKeywordFleetConsolidate` omits `keywordIds` on global wildcard `keyword_sweep`
 *     while forwarding `keywordIds` on scoped, intake-batch, and `pin_partition` runs.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { assertPinSoleOwnerForDestructiveOp } from '../src/modules/workspaces/pin-admission-sql.mjs';
import { otherWorkspaceCrawledGraphCandidateLinksSql } from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { deletePinAtomicallyInWorkspace } from '../src/routes/pins-helpers.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  buildEligibleAutolinkCtesSqlForTest,
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import {
  TEST_API_KEY,
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp
} from './helpers/mock-harness.mjs';

const PIN_ID = '900000001412';

describe('262.1 L12 — Complete 17-Table other_ws_links Cross-Workspace Destructive Guard', () => {
  it('covers all 17 sibling-workspace pin-referencing branches with 0 status/pause/mode/dead-table filters', async () => {
    const sql = createMockSql((q) => {
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 2 }];
      return [];
    });

    const guard = await assertPinSoleOwnerForDestructiveOp(sql, PIN_ID, 1);
    assert.deepEqual(guard, { owned: true, otherWorkspaceCount: 2, isSoleOwner: false });
    assert.equal(sql.calls.length, 2, 'Must run FOR UPDATE lock followed by sole-owner CTE query');
    assert.match(sql.calls[0].sql, /SELECT pin_id FROM universal_master_pins WHERE pin_id = \$1 FOR UPDATE/i);

    const fullQuery = sql.calls[1].sql;
    const otherBlock = fullQuery.slice(fullQuery.indexOf('other_ws_links(wid) AS'));
    assert.ok(otherBlock.length > 0, 'Expected other_ws_links(wid) CTE');

    // All 17 sibling-workspace branches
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
      ['10. keyword_serp_daily_history', /FROM keyword_serp_daily_history ksdh WHERE ksdh\.pin_id = \$\d+ AND ksdh\.workspace_id <> \$\d+/i],
      ['11. keyword_serp_promoted_pins', /FROM keyword_serp_promoted_pins kspp WHERE kspp\.pin_id = \$\d+ AND kspp\.workspace_id <> \$\d+/i],
      ['12. newborn_run_candidates', /FROM newborn_run_candidates nrc WHERE nrc\.pin_id = \$\d+ AND nrc\.workspace_id <> \$\d+/i],
      ['13. workspace_keywords.top_pin_id', /FROM workspace_keywords wk WHERE wk\.top_pin_id = \$\d+ AND wk\.workspace_id <> \$\d+/i],
      ['14. campaign_dismissed_pins', /FROM campaign_dismissed_pins cdp WHERE cdp\.pin_id = \$\d+ AND cdp\.workspace_id <> \$\d+/i],
      ['15. keyword_ignored_pins', /FROM keyword_ignored_pins kip WHERE kip\.pin_id = \$\d+ AND kip\.workspace_id <> \$\d+/i],
      ['16a. keyword_popular_pins_history via workspace_keywords', /FROM keyword_popular_pins_history kpph_w\s+JOIN workspace_keywords wk_p ON wk_p\.keyword_id = kpph_w\.keyword_id\s+WHERE kpph_w\.resolved_pin_id = \$\d+ AND wk_p\.workspace_id <> \$\d+/i],
      ['16b. keyword_popular_pins_history via keyword_folder_items', /FROM keyword_popular_pins_history kpph_f\s+JOIN keyword_folder_items kfi_p ON kfi_p\.keyword_id = kpph_f\.keyword_id\s+WHERE kpph_f\.resolved_pin_id = \$\d+ AND kfi_p\.workspace_id <> \$\d+/i],
      ['17a. candidate_graph_nodes.candidate_pin_id (crawled cpgs lock)', /FROM candidate_graph_nodes cgn\s+JOIN campaign_pin_graph_seeds cpgs ON cpgs\.seed_pin_id = cgn\.seed_pin_id\s+WHERE cgn\.candidate_pin_id = \$\d+ AND cpgs\.workspace_id <> \$\d+\s+AND \(cpgs\.status = 'crawled' OR cpgs\.last_crawled_at IS NOT NULL\)/i],
      ['17b. candidate_graph_nodes.seed_pin_id', /FROM candidate_graph_nodes cgn_s\s+JOIN campaign_pin_graph_seeds cpgs_s ON cpgs_s\.seed_pin_id = cgn_s\.seed_pin_id\s+WHERE cgn_s\.seed_pin_id = \$\d+ AND cpgs_s\.workspace_id <> \$\d+/i],
      ['17c. cluster_seeds.pin_id', /FROM cluster_seeds cs_self[\s\S]*WHERE cs_self\.pin_id = \$\d+/i]
    ];
    for (const [label, re] of requiredBranches) {
      assert.match(otherBlock, re, `other_ws_links missing required branch: ${label}`);
    }

    // Forbidden filters & global/ephemeral/dropped tables must have 0 occurrences in other_ws_links
    for (const [label, re] of [
      ['is_paused = FALSE', /is_paused\s*=\s*FALSE/i],
      ['is_active = TRUE', /is_active\s*=\s*TRUE/i],
      ['sweep_mode = full_sweep', /sweep_mode\s*=\s*'full_sweep'/i],
      ['tracking_mode = full_sweep', /tracking_mode\s*=\s*'full_sweep'/i],
      ['stage <> discarded', /stage\s*<>\s*'discarded'/i],
      ['competitor_seed_pins', /\bcompetitor_seed_pins\b/i],
      ['pins_daily_metrics', /\bpins_daily_metrics\b/i],
      ['phase1b_work_batches', /\bphase1b_work_batches\b/i],
      ['NOT EXISTS keyword_ignored_pins', /NOT\s+EXISTS\s*\([\s\S]*keyword_ignored_pins/i]
    ]) {
      assert.equal(re.test(otherBlock), false, `other_ws_links must have 0 occurrences of ${label}`);
    }

    // Direct fragment & error-path sanity
    const frag = otherWorkspaceCrawledGraphCandidateLinksSql(sql, 2, PIN_ID);
    assert.match(frag.text, /cgn_s\.seed_pin_id = \$\d+/i);
    assert.match(frag.text, /cs_self\.pin_id = \$\d+/i);
    await assert.rejects(() => assertPinSoleOwnerForDestructiveOp(sql, '', 1), (e) => e?.status === 400);
    const unownedSql = createMockSql((q) => (/WITH caller_links AS/i.test(q) ? [{ owned: false, other_workspace_count: 1 }] : []));
    await assert.rejects(() => assertPinSoleOwnerForDestructiveOp(unownedSql, PIN_ID, 2), (e) => e?.status === 404);
  });
});

describe('262.2 L12 — Caller Pointer Clears, Sole-Owner Purge & Zero Post-CASCADE / Tombstone Deletes', () => {
  it('clears caller workspace_keywords & keyword_expansions pointers, omits 3 post-CASCADE deletes, and preserves tombstones', async () => {
    const runDelete = async (otherWsCount) => {
      const sql = createMockSql((q) => {
        if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: otherWsCount }];
        return [];
      });
      const out = await deletePinAtomicallyInWorkspace(sql, PIN_ID, 2);
      return { out, calls: sql.calls };
    };

    // A. Shared pin unlink (other_workspace_count = 1 -> isSoleOwner = false)
    const shared = await runDelete(1);
    assert.equal(shared.out.isSoleOwner, false);
    assert.ok(shared.calls.every((c) => c.inTx === true), 'All unlink queries must run inside runInTx');
    const wkShared = shared.calls.find((c) => /UPDATE workspace_keywords SET top_pin_id = NULL WHERE workspace_id = \$1 AND top_pin_id = \$2/i.test(c.sql));
    const keShared = shared.calls.find((c) => /UPDATE keyword_expansions SET seed_pin_id = NULL WHERE workspace_id = \$1 AND seed_pin_id = \$2/i.test(c.sql));
    assert.deepEqual(wkShared?.values, [2, PIN_ID], 'Must clear caller workspace_keywords.top_pin_id');
    assert.deepEqual(keShared?.values, [2, PIN_ID], 'Must clear caller keyword_expansions.seed_pin_id');
    for (const forbidden of [
      /DELETE FROM universal_master_pins\b/i,
      /DELETE FROM candidate_graph_nodes\b/i,
      /DELETE FROM cluster_seeds\b/i,
      /DELETE FROM pins_daily_metrics\b/i,
      /DELETE FROM competitor_board_pins\b/i,
      /DELETE FROM keyword_serp_positions WHERE pin_id =/i,
      /DELETE FROM (?:public\.)?keyword_ignored_pins\b/i,
      /DELETE FROM (?:public\.)?campaign_dismissed_pins\b/i
    ]) {
      assert.equal(shared.calls.some((c) => forbidden.test(c.sql)), false, `Shared unlink must never execute ${forbidden}`);
    }

    // B. Sole-owner purge (other_workspace_count = 0 -> isSoleOwner = true)
    const sole = await runDelete(0);
    assert.equal(sole.out.isSoleOwner, true);
    const wkIdx = sole.calls.findIndex((c) => /UPDATE workspace_keywords SET top_pin_id = NULL WHERE workspace_id = \$1 AND top_pin_id = \$2/i.test(c.sql));
    const keIdx = sole.calls.findIndex((c) => /UPDATE keyword_expansions SET seed_pin_id = NULL WHERE workspace_id = \$1 AND seed_pin_id = \$2/i.test(c.sql));
    const umpIdx = sole.calls.findIndex((c) => /DELETE FROM universal_master_pins WHERE pin_id = \$1/i.test(c.sql));
    assert.ok(wkIdx >= 0 && keIdx > wkIdx && umpIdx > keIdx, 'Caller pointer clears must execute BEFORE universal_master_pins purge');
    assert.ok(sole.calls.some((c) => /DELETE FROM keyword_serp_daily_history[\s\S]*workspace_id = ANY\(ARRAY\(SELECT id FROM workspaces\)\)[\s\S]*pin_id = \$1/i.test(c.sql)));
    assert.ok(sole.calls.some((c) => /DELETE FROM candidate_graph_nodes WHERE candidate_pin_id = \$1 OR seed_pin_id = \$2/i.test(c.sql)));
    assert.ok(sole.calls.some((c) => /DELETE FROM cluster_seeds WHERE pin_id = \$1/i.test(c.sql)));

    // Strictly 0 post-CASCADE deletes & 0 tombstone deletes
    assert.equal(sole.calls.some((c) => /DELETE FROM pins_daily_metrics\b/i.test(c.sql)), false);
    assert.equal(sole.calls.some((c) => /DELETE FROM competitor_board_pins\b/i.test(c.sql)), false);
    assert.equal(sole.calls.some((c) => /DELETE FROM keyword_serp_positions WHERE pin_id =/i.test(c.sql)), false);
    assert.equal(sole.calls.some((c) => /DELETE FROM (?:public\.)?(?:keyword_ignored_pins|campaign_dismissed_pins)\b/i.test(c.sql)), false);

    // C. End-to-end HTTP DELETE /api/pins/:pin_id honors shared vs sole-owner semantics
    let mockOtherCount = 1;
    const httpSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: mockOtherCount }];
      return [];
    });
    const app = makeTestApp({ sql: httpSql });
    try {
      const rShared = await app.inject({ method: 'DELETE', url: `/api/pins/${PIN_ID}`, headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' } });
      assert.deepEqual([rShared.statusCode, rShared.json().purged, rShared.json().unlinked_only], [200, false, true]);
      httpSql.calls.length = 0;

      mockOtherCount = 0;
      const rSole = await app.inject({ method: 'DELETE', url: `/api/pins/${PIN_ID}`, headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' } });
      assert.deepEqual([rSole.statusCode, rSole.json().purged], [200, true]);
      assert.ok(httpSql.calls.some((c) => /UPDATE workspace_keywords SET top_pin_id = NULL/i.test(c.sql)));
      assert.ok(httpSql.calls.some((c) => /UPDATE keyword_expansions SET seed_pin_id = NULL/i.test(c.sql)));
      assert.equal(httpSql.calls.some((c) => /DELETE FROM (?:pins_daily_metrics|competitor_board_pins|keyword_ignored_pins|campaign_dismissed_pins)\b/i.test(c.sql)), false);
    } finally {
      await app.close();
    }
  });
});

describe('262.3 L13 Part 2 — 277x Zero-DDL Autolink SQL (Partial Index, Deduplicated Pins, Raw UNNEST & non_biz_handles Anti-Join)', () => {
  it('emits ksp.is_displaced = FALSE, deduplicated surface_folder_pins, raw UNNEST lateral & materialized non_biz_handles with 0 correlated trends_cache EXISTS', async () => {
    const spy = createMockSql(() => []);

    // 1. campaign-scope-sql.mjs uses ksp.is_displaced = FALSE (matches partial index idx_ksp_ws_active_pin)
    const fiveSurf = buildCampaignFiveSurfacePinsSql(spy, { foldersCteAlias: 'eligible_folders' });
    assert.match(fiveSurf.text, /ksp\.is_displaced = FALSE/i);
    assert.equal(/ksp\.is_displaced IS FALSE/i.test(fiveSurf.text), false, 'Must use = FALSE (not IS FALSE) for partial index match');

    // 2. Direct buildEligibleAutolinkCtesSqlForTest & linkEligibleCampaignCreatorsToFoldersSql (dryRun + apply)
    const ctesFrag = buildEligibleAutolinkCtesSqlForTest(spy, { workspaceId: 2, folderId: 14 });
    const drySql = createMockSql(() => [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }]);
    const dryRes = await linkEligibleCampaignCreatorsToFoldersSql(drySql, { workspaceId: 2, folderId: 14, dryRun: true });
    assert.deepEqual(dryRes, { linked: 0, candidates: 1, folder_ids: [14], dry_run: true });

    for (const [label, text, vals] of [
      ['buildEligibleAutolinkCtesSqlForTest', ctesFrag.text, ctesFrag.values],
      ['linkEligibleCampaignCreatorsToFoldersSql(dryRun)', drySql.calls[0].sql, drySql.calls[0].values]
    ]) {
      assert.match(text, /ksp\.is_displaced = FALSE/i, `${label}: must use ksp.is_displaced = FALSE`);
      assert.equal(/ksp\.is_displaced IS FALSE/i.test(text), false, `${label}: must not emit ksp.is_displaced IS FALSE`);
      assert.match(text, /surface_folder_pins AS MATERIALIZED \(\s*SELECT DISTINCT raw_sp\.folder_id, raw_sp\.workspace_id, raw_sp\.pin_id\s+FROM \(/i, `${label}: must deduplicate surface_folder_pins`);
      assert.match(text, /CROSS JOIN LATERAL UNNEST\(ARRAY\[ump\.creator_username, ump\.origin_creator_username, ump\.pinner_username, ump\.domain_official_username\]\) AS h\(raw_username\)/i, `${label}: must use buildPinCreatorRawHandlesLateralSql`);
      assert.equal(/is_origin_creator|is_saved_by_pinner|is_domain_owner/i.test(text), false, `${label}: must not emit unused role booleans`);
      assert.match(text, /non_biz_handles AS MATERIALIZED \(\s*SELECT tc_nb\.filter_key AS username\s+FROM trends_cache tc_nb\s+WHERE tc_nb\.cache_kind = \$\d+\s+AND tc_nb\.country = \$\d+\s+AND tc_nb\.expires_at > NOW\(\)\s*\)/i, `${label}: must materialize non_biz_handles once`);
      assert.match(text, /LEFT JOIN non_biz_handles nbh ON nbh\.username = cp\.username/i, `${label}: must anti-join non_biz_handles`);
      assert.match(text, /COALESCE\(cp\.profile_status, 'active'\) NOT IN \('removed_404', 'personal'\)\s+AND cp\.deleted_at IS NULL\s+AND nbh\.username IS NULL/i, `${label}: must apply flat profile_status + deleted_at + nbh.username IS NULL filter`);
      assert.equal(/EXISTS\s*\(\s*SELECT 1 FROM trends_cache\b/i.test(text), false, `${label}: must emit 0 correlated EXISTS (SELECT 1 FROM trends_cache ...)`);
      assert.equal(vals.includes('creator_non_business') && vals.includes('GL'), true, `${label}: must bind creator_non_business and GL`);
    }

    // 3. linkSpecificCreatorsToEligibleFoldersSql preserves incoming-first + values[0], dedups surface_folder_pins, uses raw UNNEST & non_biz_handles anti-join
    const specSql = createMockSql((q) => {
      if (/SELECT DISTINCT ef\.workspace_id/i.test(q)) return [{ workspace_id: 2 }];
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ id: 1 }];
      return [];
    });
    const linked = await linkSpecificCreatorsToEligibleFoldersSql(specSql, [{ competitor_id: 77, username: '@Origin_Chef' }]);
    assert.equal(linked, 1);
    const insCall = specSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.ok(insCall);
    assert.match(insCall.sql, /WITH incoming AS MATERIALIZED[\s\S]*COALESCE\(cp\.profile_status, 'active'\) NOT IN \('removed_404', 'personal'\)\s+AND cp\.deleted_at IS NULL/i);
    assert.match(insCall.sql, /non_biz_handles AS MATERIALIZED \(\s*SELECT tc_nb\.filter_key AS username\s+FROM trends_cache tc_nb\s+WHERE tc_nb\.cache_kind = \$\d+\s+AND tc_nb\.country = \$\d+\s+AND tc_nb\.expires_at > NOW\(\)\s*\)/i);
    assert.match(insCall.sql, /LEFT JOIN non_biz_handles nbh ON nbh\.username = cp\.username\s+WHERE nbh\.username IS NULL/i);
    assert.match(insCall.sql, /surface_folder_pins AS MATERIALIZED \(\s*SELECT DISTINCT raw_sp\.folder_id, raw_sp\.workspace_id, raw_sp\.pin_id\s+FROM \(/i);
    assert.match(insCall.sql, /CROSS JOIN LATERAL UNNEST\(ARRAY\[ump\.creator_username, ump\.origin_creator_username, ump\.pinner_username, ump\.domain_official_username\]\) AS h\(raw_username\)/i);
    assert.equal(/EXISTS\s*\(\s*SELECT 1 FROM trends_cache\b/i.test(insCall.sql), false, 'linkSpecificCreatorsToEligibleFoldersSql must emit 0 correlated trends_cache EXISTS');
    assert.equal(/ksp\.is_displaced IS FALSE/i.test(insCall.sql), false);
    assert.ok(insCall.values.includes('creator_non_business') && insCall.values.includes('GL'));
  });
});

describe('262.4 L13 Part 2 — keyword-fleet-consolidate useKwFilter Guard on Autolink', () => {
  const makeConsolidateSql = ({ broadcastIds = [11, 12, 13], singleKw = { id: 41, keyword: 'linen curtain' } } = {}) =>
    createMockSql((q) => {
      if (/AS target_pin_count[\s\S]*FROM tracked_keywords tk/i.test(q)) {
        return broadcastIds.map((id) => ({ id, keyword: `kw_${id}`, category: 'Home', target_pin_count: 25, last_crawled_at: '2026-12-28T00:00:00Z', total_inspected_pins: 10 }));
      }
      if (/FROM tracked_keywords tk\s+WHERE LOWER\(tk\.keyword\) =/i.test(q)) {
        return [{ ...singleKw, category: 'Home', updated_at: '2026-12-28T00:00:00Z', last_crawled_at: '2026-12-28T00:00:00Z' }];
      }
      if (/AS active_count/i.test(q)) return [{ active_count: 5, total_active_saves: 500, total_active_repins: 50 }];
      if (/AS displaced_vault/i.test(q)) return [{ displaced_vault: 1 }];
      if (/SELECT DISTINCT cl\.workspace_id, cl\.username/i.test(q)) return [{ workspace_id: 2, username: 'linen_maker' }];
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }];
      return [];
    });

  it('omits keywordIds from autolink on global wildcard keyword_sweep while forwarding keywordIds on scoped, intake-batch & pin_partition runs', async () => {
    // 1. Global wildcard keyword_sweep -> omits keywordIds (0 kfi_scope.keyword_id = ANY / 0 kfi.keyword_id = ANY)
    const wildSql = makeConsolidateSql({ broadcastIds: [11, 12, 13] });
    const wildOut = await runKeywordFleetConsolidate({
      sql: wildSql,
      env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', WORKSPACE_ID: 'all', STAGE1B_RESULT: 'skipped' }
    });
    assert.equal(wildOut.skipped, false);
    const wildLinkCall = wildSql.calls.find((c) => /SELECT DISTINCT cl\.workspace_id, cl\.username/i.test(c.sql));
    assert.ok(wildLinkCall, 'Global wildcard consolidate must still run autolink');
    assert.equal(/kfi_scope\.keyword_id = ANY/i.test(wildLinkCall.sql), false, 'Global wildcard keyword_sweep must omit keywordIds filter on eligible_folders');
    assert.equal(/kfi\.keyword_id = ANY/i.test(wildLinkCall.sql), false, 'Global wildcard keyword_sweep must omit keywordIds filter on 5-surface pins');
    assert.equal(/kfi_ctp/i.test(wildLinkCall.sql), false, 'Global wildcard keyword_sweep must omit keywordIds ctp filter');

    // 2. Scoped non-wildcard keyword_sweep -> forwards keywordIds
    const scopedSql = makeConsolidateSql({ broadcastIds: [21, 22] });
    await runKeywordFleetConsolidate({
      sql: scopedSql,
      env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'matcha bowl, ceramic mug', WORKSPACE_ID: '2', STAGE1B_RESULT: 'skipped' }
    });
    const scopedLinkCall = scopedSql.calls.find((c) => /SELECT DISTINCT cl\.workspace_id, cl\.username/i.test(c.sql));
    assert.ok(scopedLinkCall && /kfi_scope\.keyword_id = ANY/i.test(scopedLinkCall.sql) && /kfi\.keyword_id = ANY/i.test(scopedLinkCall.sql), 'Scoped keyword_sweep must forward keywordIds');
    assert.ok(scopedLinkCall.values.some((v) => Array.isArray(v) && v.length === 2 && v[0] === 21 && v[1] === 22));

    // 3. Intake-batch keyword_sweep -> forwards keywordIds
    const intakeSql = makeConsolidateSql({ broadcastIds: [31, 32] });
    await runKeywordFleetConsolidate({
      sql: intakeSql,
      env: { MODE: 'keyword_sweep', WORKSPACE_ID: '2', INTAKE_BATCH_ID: 'intake_ws_2_batch01', STAGE1B_RESULT: 'skipped' }
    });
    const intakeLinkCall = intakeSql.calls.find((c) => /SELECT DISTINCT cl\.workspace_id, cl\.username/i.test(c.sql));
    assert.ok(intakeLinkCall && /kfi_scope\.keyword_id = ANY/i.test(intakeLinkCall.sql) && /kfi\.keyword_id = ANY/i.test(intakeLinkCall.sql), 'Intake-batch keyword_sweep must forward keywordIds');
    assert.ok(intakeLinkCall.values.some((v) => Array.isArray(v) && v.length === 2 && v[0] === 31 && v[1] === 32));

    // 4. Single-keyword pin_partition -> forwards keywordIds
    const partSql = makeConsolidateSql({ singleKw: { id: 41, keyword: 'linen curtain' } });
    await runKeywordFleetConsolidate({
      sql: partSql,
      env: { MODE: 'pin_partition', TARGET_KEYWORD: 'linen curtain', WORKSPACE_ID: '2', STAGE1B_RESULT: 'skipped' }
    });
    const partLinkCall = partSql.calls.find((c) => /SELECT DISTINCT cl\.workspace_id, cl\.username/i.test(c.sql));
    assert.ok(partLinkCall && /kfi_scope\.keyword_id = ANY/i.test(partLinkCall.sql) && /kfi\.keyword_id = ANY/i.test(partLinkCall.sql), 'pin_partition must forward keywordIds');
    assert.ok(partLinkCall.values.some((v) => Array.isArray(v) && v.length === 1 && v[0] === 41));
  });
});
