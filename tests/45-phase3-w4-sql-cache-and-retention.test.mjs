/**
 * tests/45-phase3-w4-sql-cache-and-retention.test.mjs
 *
 * Objective 4.1 Behavioral Suite:
 * 1. Canonical Migration 005/006/007 & CANONICAL_V6_MIGRATIONS (dynamic length, 007 LF-only / 0 BOM)
 * 2. Hot UI SQL acceleration contracts (Q12a/b/c, Q1a, Q2, Q3b, Q3c, Q4, Q6a, Q7, Q10, Q11a, Q11b)
 * 3. Advisory-locked domain rollup (single set_config + pg_try_advisory_xact_lock, contention skip)
 * 4. candidate_graph_nodes HOT preservation & graph-writer-normalize extraction
 * 5. TtlSingleflightCache maxBytes byte-budget accounting & LRU eviction + registry byte caps
 * 6. Pure-JS/SQL batched telemetry retention pruner (Day-1 MIN anchor baseline + global-sweep gating)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CANONICAL_V6_MIGRATIONS, isAppliedMapCanonicalV6 } from '../scripts/lib/migrate-cleanup.mjs';
import { getMigrationFiles, validateMigrationContent, splitSqlStatements } from '../scripts/migrate.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../src/domain/pin-intelligence-domain.mjs';
import {
  queryAutocompleteKeywords,
  queryAutocompleteDomains,
  queryAutocompletePins
} from '../src/modules/search/autocomplete-queries.mjs';
import { querySinglePassBreakoutRadar } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { queryFoldersListWithCounts, querySingleFolderWithCounts } from '../src/modules/keywords/folders-read-sql.mjs';
import { getCampaignTrackedPinsSummary } from '../src/modules/workspaces/campaign-tracking-service.mjs';
import { listFolderCreatorsWithDiscovery, autoDiscoverFolderCreatorsForKeyword } from '../src/modules/keywords/folders-creators-discovery.mjs';
import { listKeywordNewbornPins } from '../src/modules/newborn/keyword-newborn-service.mjs';
import { listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-service.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import {
  upsertCandidateGraphEdges,
  extractCreatorAndLinkMeta
} from '../src/modules/related-pins/graph-writer.mjs';
import { deduplicateAndSortCandidateEdges } from '../src/modules/related-pins/graph-writer-normalize.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import { createEdgeCachePrimitives } from '../src/http/edge-cache.mjs';
import { crossoverCache, scopedTaxonomyCache, pulseMemoryCache } from '../src/lib/cache-registry.mjs';
import { runTelemetryRetentionPruner } from '../scripts/lib/retention-pruner.mjs';
import { runMaintenanceRetention } from '../scripts/maintenance-retention.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { createMockSql, loadMigrationBytes } from './helpers/mock-harness.mjs';

describe('45.1 Consolidated Clean-Slate 001..006 & CANONICAL_V6_MIGRATIONS Contract', () => {
  it('registers dynamic canonical 001..006 migrations and enforces LF-only DDL with 0 BOM', async () => {
    const files = getMigrationFiles();
    assert.equal(files.length, CANONICAL_V6_MIGRATIONS.length);
    assert.equal(files.length, 6);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS, [
      { version: '001', name: 'clean_schema' },
      { version: '002', name: 'cookie_pool_and_work_items' },
      { version: '003', name: 'hub_stats_retention_and_storage_hygiene' },
      { version: '004', name: 'settings_ssot_and_autovacuum' },
      { version: '005', name: 'pg16_scaling_indexes_and_btree_hygiene' },
      { version: '006', name: 'domain_backoff_and_status_ssot' }
    ]);

    const appliedMap = new Map(CANONICAL_V6_MIGRATIONS.map((m) => [m.version, { version: m.version, name: m.name }]));
    assert.equal(isAppliedMapCanonicalV6(appliedMap), true);

    const [mig001, mig002, mig003, mig004, mig005, mig006] = files;
    assert.equal(mig001.filename, '001_clean_schema.sql');
    assert.equal(mig002.filename, '002_cookie_pool_and_work_items.sql');
    assert.equal(mig003.filename, '003_hub_stats_retention_and_storage_hygiene.sql');
    assert.equal(mig004.filename, '004_settings_ssot_and_autovacuum.sql');
    assert.equal(mig005.filename, '005_pg16_scaling_indexes_and_btree_hygiene.sql');
    assert.equal(mig006.filename, '006_domain_backoff_and_status_ssot.sql');

    const raw = await loadMigrationBytes('001_clean_schema.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '001 must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '001 must have 0 UTF-8 BOM');
    const text = raw.toString('utf8');
    const validation = validateMigrationContent(mig001, text);
    assert.equal(validation.valid, true);
    assert.equal(validation.hasConcurrently, false);

    for (const mig of [mig002, mig003, mig004, mig005, mig006]) {
      const rawBytes = await loadMigrationBytes(mig.filename);
      assert.equal(rawBytes.filter((b) => b === 13).length, 0, `${mig.version} must have 0 CR bytes`);
      assert.equal(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf, false, `${mig.version} must have 0 UTF-8 BOM`);
      const val = validateMigrationContent(mig, rawBytes.toString('utf8'));
      assert.equal(val.valid, true);
      assert.equal(val.hasConcurrently, false);
    }

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, '')).join('\n');
    for (const required of [
      'auth_cooldown_until', 'newborn_cluster_keywords', 'source_cluster_id',
      'auth_daily_date', 'auth_daily_requests', 'auth_last_seen_at',
      'idx_tk_lower_keyword_trgm', 'idx_ump_search_trgm',
      'chk_ump_no_self_root', 'chk_ws_settings_top_n', 'chk_ww_domain_rfc_ext',
      'idx_kspp_sig_unlinked', 'idx_kspp_ws_pin', 'idx_ump_image_signature',
      'pinterest_interest_taxonomy', 'workspace_linkless_rollup'
    ]) {
      assert.ok(stmts.includes(required), `001 must contain ${required}`);
    }
    assert.equal(/\bDROP\s+INDEX\b|\bCONCURRENTLY\b/i.test(stmts), false);
  });
});

describe('45.2 Hot UI SQL Acceleration Contracts (Q12, Q1a, Q2, Q3b/c, Q4, Q6a, Q7, Q10, Q11a/b)', () => {
  it('Q12a/b/c Cmd+K uses trigram predicates, rollup_ready InitPlan, and candidate-first pin lookup', async () => {
    const sql = createMockSql(() => []);
    const textNorm = { raw: 'chris', matchPattern: '%chris%', prefixPattern: 'chris%' };
    const numNorm = { raw: '1098245059167667976', matchPattern: '%1098245059167667976%', prefixPattern: '1098245059167667976%' };

    await queryAutocompleteKeywords(sql, { wid: 1, norm: textNorm, lim: 5 });
    const q12a = sql.calls[0].sql;
    assert.match(q12a, /WITH matched_kw AS/i);
    assert.match(q12a, /LOWER\(tk\.keyword::text\)\s+LIKE/i);
    assert.equal((q12a.match(/BOOL_OR\(kfi_a\.is_active\)/g) || []).length, 1, 'Q12a must compute BOOL_OR once');

    await queryAutocompleteDomains(sql, { wid: 1, norm: textNorm, lim: 5 });
    const q12b = sql.calls[1];
    assert.match(q12b.sql, /WITH rollup_ready AS \([\s\S]*domain_intelligence_rollup/i);
    assert.match(q12b.sql, /NOT \(SELECT ready FROM rollup_ready\)/i);
    assert.ok(q12b.values.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX));

    await queryAutocompletePins(sql, { wid: 1, norm: textNorm, lim: 5 });
    const q12cText = sql.calls[2];
    assert.match(q12cText.sql, /\bcandidate_pins AS MATERIALIZED\b/i);
    assert.match(q12cText.sql, /\(LOWER\(COALESCE\(ump\.title, ''\)\) \|\| ' ' \|\| LOWER\(COALESCE\(ump\.clean_domain, ''\)\)\) LIKE/i);
    assert.ok(q12cText.values.includes(false), 'Non-numeric query must disable numeric pin_id prefix branch');

    await queryAutocompletePins(sql, { wid: 1, norm: numNorm, lim: 5 });
    const q12cNum = sql.calls[3];
    assert.ok(q12cNum.values.includes(true), 'Numeric query must enable numeric pin_id prefix branch');
    assert.match(q12cNum.sql, /EXISTS \([\s\S]*competitor_board_pins cbp/i);
  });

  it('Q1a Single-Pass Pulse Radar & Q2 Folders Summary preserve semantics while pruning duplicate work', async () => {
    const sql = createMockSql(() => [{ active_domains_24h: 4 }]);
    await querySinglePassBreakoutRadar(sql, { wid: 1, folderIdNum: null, windowParam: '24h' });
    const q1a = sql.calls.find((c) => !/SET LOCAL jit/i.test(c.sql));
    assert.match(q1a.sql, /daily_save_velocity/i);
    assert.doesNotMatch(q1a.sql, /competitor_board_pins|fci\.folder_id/i, 'Q1a single-pass pulse must stay discovery-only (no competitor_board_pins scan)');
    assert.equal(q1a.sql.includes("'uploaded by user'") || q1a.values.includes('uploaded by user'), false, 'Q1a must use is_linkless instead of uploaded by user sentinel');
    assert.match(q1a.sql, /\bis_linkless\b/i);
    assert.ok(q1a.values.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX));

    const fSql = createMockSql(() => []);
    await queryFoldersListWithCounts(fSql, { projectId: 'default', wid: 1 });
    await querySingleFolderWithCounts(fSql, { fid: 2, wid: 1 });
    for (const call of fSql.calls) {
      assert.match(call.sql, /newborn_inbox_count/i, 'Q2 must preserve newborn_inbox_count projection');
      assert.match(call.sql, /campaign_dismissed_pins/i, 'Q2 must enforce campaign_dismissed_pins exclusion');
      assert.ok(call.values.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX), 'Q2 must parameterize PINTEREST_INTERNAL_DOMAIN_SQL_REGEX');
      assert.doesNotMatch(call.sql, /'catalog' AS item_source|competitor_board_pins/i, 'Q2 must stay discovery-only (no legacy catalog/competitor_board_pins branch)');
      assert.doesNotMatch(call.sql, /\bpin_status\s+AS\s*\(/i, 'Q2 must eliminate redundant pin_status re-aggregation');
    }
  });

  it('Q3b/Q3c/Q4/Q6a/Q7/Q10/Q11a/Q11b use indexable joins, pre-lateral paging, and One-Time Filters', async () => {
    // Q3b
    const q3bSql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 2, workspace_id: 1, name: 'F' }] : []));
    await getCampaignTrackedPinsSummary(q3bSql, { folderId: 2, workspaceId: 1 });
    const q3b = q3bSql.calls.find((c) => /WITH paged_ctp AS/i.test(c.sql)).sql;
    assert.match(q3b, /WITH paged_ctp AS/i);
    assert.match(q3b, /ws_pin_anchors/i);
    assert.match(q3b, /ws_gate\.needs_ws_escalation/i);
    assert.match(q3b, /ORDER BY pdm\.recorded_date DESC[\s\S]*LIMIT 2/i);
    assert.match(q3b, /MAX\(pdm\.recorded_date\)\s*-\s*MIN\(pdm\.recorded_date\)/i);

    // Q3c
    const q3cSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 2, workspace_id: 1, name: 'F', metadata: {} }];
      if (/FROM keyword_folder_items kfi/i.test(q) && /JOIN keyword_folders f/i.test(q)) return [{ id: 2, workspace_id: 1, name: 'F', metadata: {}, auto_track_serp_creators: true }];
      return [];
    });
    await listFolderCreatorsWithDiscovery(q3cSql, 2, { workspaceId: 1 });
    await autoDiscoverFolderCreatorsForKeyword(q3cSql, 9, { workspaceId: 1 });
    const q3cMain = q3cSql.calls.find((c) => /JOIN\s+competitor_profiles\s+cp/i.test(c.sql) && /cp\.username\s*=/i.test(c.sql));
    assert.ok(q3cMain, 'Q3c must execute sargable cp.username = join');
    const q3cBeforeAnchors = q3cMain.sql.split(/ws_pin_anchors/i)[0] || '';
    assert.match(q3cBeforeAnchors, /all_folder_pins/i, 'Q3c must build all_folder_pins before ws_pin_anchors');
    assert.doesNotMatch(q3cBeforeAnchors, /competitor_board_pins/i, 'Q3c candidate discovery (all_folder_pins) must not scan competitor_board_pins');

    // Q6a
    const q6Sql = createMockSql((q) => {
      if (/WITH kw_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 7, keyword: 'autumn decor' }];
      return [];
    });
    await listKeywordNewbornPins(q6Sql, { keywordId: 7, workspaceId: 1, sort: 'saves' });
    const q6Saves = q6Sql.calls.find((c) => /is_watchlisted/i.test(c.sql)).sql;
    assert.match(q6Saves, /WITH paged_wnp AS/i, 'Non-velocity sort must page before pdm_anchor lateral');
    q6Sql.calls.length = 0;
    await listKeywordNewbornPins(q6Sql, { keywordId: 7, workspaceId: 1, sort: 'velocity' });
    const q6Vel = q6Sql.calls.find((c) => /is_watchlisted/i.test(c.sql)).sql;
    assert.doesNotMatch(q6Vel, /WITH paged_wnp AS/i, 'Velocity sort must compute pdm_anchor before ordering');

    // Q7
    const q7Sql = createMockSql(() => []);
    await listCompetitors(q7Sql, { workspaceId: 1 });
    assert.match(q7Sql.calls[0].sql, /GROUP BY fci\.competitor_id[\s\S]*\) fci_agg ON fci_agg\.competitor_id = cp\.id/i);
    assert.equal((q7Sql.calls[0].sql.match(/FROM folder_competitor_items fci\b/g) || []).length, 1);

    // Q10 & Q11a
    const q10Sql = createMockSql(() => []);
    await listWatchlist(q10Sql, { workspaceId: 1 });
    assert.match(q10Sql.calls[0].sql, /dir\.domain\s*=\s*(?:LOWER\()?w\.entity_key/i);
    assert.match(q10Sql.calls[0].sql, /df\.domain\s*=\s*(?:LOWER\()?w\.entity_key/i);
    assert.doesNotMatch(q10Sql.calls[0].sql, /LOWER\(dir\.domain\)|LOWER\(df\.domain\)/i);

    const q11aSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(q11aSql, '1098245059167667005', 1);
    assert.match(q11aSql.calls[0].sql, /dir\.domain\s*=\s*(?:LOWER\()?pr\.clean_domain/i);
    assert.match(q11aSql.calls[0].sql, /df\.domain\s*=\s*(?:LOWER\()?pr\.clean_domain/i);
    assert.doesNotMatch(q11aSql.calls[0].sql, /LOWER\(dir\.domain\)|LOWER\(df\.domain\)/i);

    // Q11b
    const q11bSql = createMockSql(() => []);
    await loadPinRelatedPinsContext(q11bSql, '1098245059167667005', { workspaceId: 1 });
    const q11b = q11bSql.calls[0].sql;
    assert.match(q11b, /base_outgoing AS MATERIALIZED/i);
    assert.match(q11b, /ws_rel_anchors/i);
    assert.match(q11b, /FROM paged_outgoing cgn/i);
    assert.doesNotMatch(q11b, /\blive_fresh_stats\b/i, 'Q11b must unify live_fresh_stats into single base_outgoing scan');
  });
});

describe('45.3 Advisory-Locked Rollup & candidate_graph_nodes HOT Hygiene', () => {
  it('combines set_config + pg_try_advisory_xact_lock(706165900, wid) and skips cleanly on lock contention', async () => {
    let rollupInsertRan = false;
    const contendedSql = createMockSql((q) => {
      if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: false }];
      if (/INSERT INTO domain_intelligence_rollup/i.test(q)) { rollupInsertRan = true; return [{ domain: 'x.com' }]; }
      return [];
    });
    const skippedRes = await refreshDomainIntelligenceRollup(contendedSql, { workspaceId: 7 });
    assert.equal(skippedRes.success, true);
    assert.equal(skippedRes.skipped, true);
    assert.equal(skippedRes.workspaces_skipped, 1);
    assert.equal(skippedRes.workspaces_refreshed, 0);
    assert.equal(rollupInsertRan, false, 'Contended advisory lock must skip rollup write');
    const lockCall = contendedSql.calls.find((c) => /pg_try_advisory_xact_lock/i.test(c.sql));
    assert.ok(lockCall && /set_config/i.test(lockCall.sql) && /706165900/.test(lockCall.sql));
    assert.ok(lockCall.values.includes(7));

    const acquiredSql = createMockSql((q) => {
      if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: true }];
      if (/INSERT INTO domain_intelligence_rollup/i.test(q)) return [{ domain: 'alpha.example' }, { domain: 'beta.example' }];
      return [];
    });
    const okRes = await refreshDomainIntelligenceRollup(acquiredSql, { workspaceId: 8 });
    assert.equal(okRes.success, true);
    assert.equal(okRes.count, 2);
    assert.equal(okRes.workspaces_refreshed, 1);
    assert.equal(okRes.skipped, undefined);
  });

  it('omits extracted_at mutation on cgn conflict updates, gates with IS DISTINCT FROM, and preserves normalize exports', async () => {
    const meta = extractCreatorAndLinkMeta({ pinner: { username: '  @chef ', full_name: 'Chef &amp; Co' }, link: 'https://food.example.com/a' });
    assert.equal(meta.creator_username, 'chef');
    assert.equal(meta.clean_domain, 'food.example.com');
    const deduped = deduplicateAndSortCandidateEdges([
      { seed_pin_id: '100000000001', candidate_pin_id: '200000000002', title: 'Good Pin', saves: 10 },
      { seed_pin_id: '100000000001', candidate_pin_id: '200000000002', title: 'Good Pin', saves: 90 }
    ]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].saves, 90);
    assert.equal(deduped[0].title, 'Good Pin');

    for (const mode of ['deep', 'quick']) {
      const sql = createMockSql(() => []);
      await upsertCandidateGraphEdges(sql, [{ seed_pin_id: '100000000001', candidate_pin_id: '200000000002', title: 'Test', saves: 42 }], { mode });
      const stmt = sql.calls[0].sql;
      const updateSection = stmt.slice(stmt.indexOf('DO UPDATE SET'));
      assert.equal(/\bextracted_at\s*=\s*NOW\(\)/i.test(updateSection), false, `${mode} conflict update must not overwrite indexed extracted_at`);
      assert.match(updateSection, /WHERE[\s\S]*IS DISTINCT FROM candidate_graph_nodes\./i, `${mode} conflict update must gate writes with IS DISTINCT FROM`);
    }
  });
});

describe('45.4 TtlSingleflightCache maxBytes Accounting & LRU Byte Eviction', () => {
  it('enforces maxBytes LRU eviction, updates currentBytes on delete/invalidate/clear, handles cycles, and wires registry caps', () => {
    const cache = new TtlSingleflightCache({ maxEntries: 100, maxBytes: 1200, defaultTtlMs: 60_000 });
    cache.set('k1', 'a'.repeat(400));
    cache.set('k2', 'b'.repeat(400));
    assert.equal(cache.size, 2);
    assert.ok(cache.currentBytes > 800 && cache.currentBytes <= 1200);

    // Touch k1 so k2 becomes least-recently-used
    assert.equal(cache.get('k1').length, 400);
    cache.set('k3', 'c'.repeat(400));
    assert.equal(cache.has('k2'), false, 'LRU entry k2 must be evicted under maxBytes pressure');
    assert.equal(cache.has('k1'), true, 'Recently accessed k1 must survive eviction');
    assert.equal(cache.has('k3'), true);
    assert.ok(cache.currentBytes <= 1200);

    // Single entry larger than maxBytes is strictly rejected without evicting existing entries (PR #34 P2-24)
    assert.equal(cache.set('huge', 'x'.repeat(2000)), null);
    assert.equal(cache.size, 2);
    assert.equal(cache.has('huge'), false);
    assert.equal(cache.oversizedRejections, 1);
    assert.ok(cache.currentBytes <= 1200);

    // Circular value must never throw
    const cyclic = { label: 'loop' };
    cyclic.self = cyclic;
    cache.set('cyc', cyclic);
    assert.ok(cache.currentBytes > 0);

    cache.delete('cyc');
    assert.equal(cache.has('cyc'), false);
    cache.invalidate('nonexistent:');
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.currentBytes, 0);

    // Configured production cache caps
    assert.equal(crossoverCache.maxBytes, 32 * 1024 * 1024);
    assert.equal(scopedTaxonomyCache.maxBytes, 32 * 1024 * 1024);
    assert.equal(pulseMemoryCache.maxBytes, 24 * 1024 * 1024);
    const edge = createEdgeCachePrimitives({ requestContextStorage: null, redactSecrets: (s) => s, safeWaitUntil: () => {} });
    assert.equal(typeof edge.getCachedOrFetch, 'function');
  });
});

describe('45.5 Batched Telemetry Retention Pruner & Global-Sweep Gating', () => {
  it('preserves 100% of Class B/C when retention_enabled=FALSE, prunes opt-in workspaces with keyset Day-1 protection, and runs ONLY on global sweep', async () => {
    // Default retention_enabled = FALSE (0 enabled workspaces): Class A runs, 0 Class B/C deletes
    const disabledSql = createMockSql(() => []);
    const disabledSummary = await runTelemetryRetentionPruner(disabledSql, {});
    assert.equal(disabledSummary.enabled_workspace_count, 0);
    assert.ok(disabledSql.calls.some((c) => /DELETE FROM trends_cache/i.test(c.sql)), 'Class A trends_cache must still run by default');
    assert.equal(disabledSql.calls.some((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql)), false, 'Class C PDM must NOT delete when retention_enabled=FALSE');

    const defaultSql = createMockSql((q) => (/WHERE retention_enabled = TRUE/i.test(q) ? [{ workspace_id: 1, retention_days: 95 }] : []));
    await runTelemetryRetentionPruner(defaultSql, {});
    const defaultPdmCall = defaultSql.calls.find((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql));
    assert.equal(defaultPdmCall.values.includes(5000), true);
    assert.equal(defaultPdmCall.values.includes(95), true);

    let pdmBatchCalls = 0;
    const pruneSql = createMockSql((q) => {
      if (/WHERE retention_enabled = TRUE/i.test(q)) return [{ workspace_id: 1, retention_days: 95 }];
      if (/DELETE FROM pins_daily_metrics/i.test(q)) {
        pdmBatchCalls += 1;
        return pdmBatchCalls === 1
          ? [{ affected_count: 2, scanned_count: 2, last_recorded_date: '2026-01-01', last_pin_id: '100' }]
          : [{ affected_count: 1, scanned_count: 1, last_recorded_date: '2026-01-02', last_pin_id: '101' }];
      }
      if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ pin_id: '9' }];
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) return [{ ad_identity_key: 'ad1' }];
      if (/DELETE FROM newborn_runs/i.test(q)) return [{ id: 10 }];
      return [];
    });
    const summary = await runTelemetryRetentionPruner(pruneSql, { batchSize: 2, maxBatchesPerTable: 5 });
    assert.equal(pdmBatchCalls, 2, 'Keyset pruner must advance cursor until scanned < batchSize');
    assert.equal(summary.pins_daily_metrics, 3);
    assert.equal(summary.keyword_serp_positions, 1);
    assert.equal(summary.keyword_serp_promoted_pins, 1);
    assert.equal(summary.newborn_runs, 1);

    const pdmCall = pruneSql.calls.find((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql));
    assert.match(pdmCall.sql, /MIN\(p2\.recorded_date\)\s+AS\s+min_date/i);
    assert.match(pdmCall.sql, /ORDER BY pdm\.recorded_date ASC, pdm\.pin_id ASC/i);
    const ksppCall = pruneSql.calls.find((c) => /DELETE FROM keyword_serp_promoted_pins/i.test(c.sql));
    assert.match(ksppCall.sql, /kspp\.is_active_latest = FALSE/i);
    const nrCall = pruneSql.calls.find((c) => /DELETE FROM newborn_runs/i.test(c.sql));
    assert.match(nrCall.sql, /nr\.started_at </i);

    // Decoupled Stage 6 Maintenance: runKeywordFleetConsolidate executes 0 retention deletes; standalone runMaintenanceRetention owns pruning + ANALYZE
    const globalSql = createMockSql((q) => (/WHERE retention_enabled = TRUE/i.test(q) ? [{ workspace_id: 1, retention_days: 95 }] : []));
    await runKeywordFleetConsolidate({ sql: globalSql, env: { MODE: 'keyword_sweep' } });
    assert.equal(globalSql.calls.some((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql)), false, 'Daily Pulse consolidate must no longer run retention pruner (decoupled to Stage 6 maintenance-retention)');

    const maintSql = createMockSql((q) => (/WHERE retention_enabled = TRUE/i.test(q) ? [{ workspace_id: 1, retention_days: 95 }] : []));
    const maintRes = await runMaintenanceRetention({ sql: maintSql, argv: [], env: {} });
    assert.ok(maintSql.calls.some((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql)), 'Stage 6 maintenance-retention must invoke retention pruner');
    assert.ok(maintRes.analyzed_tables >= 30, 'Stage 6 maintenance-retention must ANALYZE hot tables');
  });
});
