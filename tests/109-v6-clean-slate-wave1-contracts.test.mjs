/**
 * tests/109-v6-clean-slate-wave1-contracts.test.mjs
 *
 * Wave 1 Clean-Slate V6 Architectural Overhaul Behavioral & Contract Suite (< 490 NL, 0 node:fs read):
 * - 109A: Dynamic CANONICAL_V6_MIGRATIONS & getCanonicalV6Migrations(dir), 0 legacy 002..007 files,
 *         TimeZone: 'UTC' default in buildPostgresClientOptions, and ensureDatabaseJitOff SQL.
 * - 109B: Lossless Taxonomy JSONB Diet (>200 items zero truncation, raw DB vs 1x decode,
 *         normalizeTaxonomyBreadcrumbLinks reconstruction, trends-cache 'interest_taxonomy' RangeError).
 * - 109C: Linkless Rollup Split (workspace_linkless_rollup, avg_velocity AVG(GREATEST(dp.velocity, 0)),
 *         linkless_summary / is_linkless, zero 'uploaded by user' sentinel SQL across rollup/enrichment/pulse).
 * - 109D: FORBIDDEN_UMP_METADATA_KEYS (25 incl. has_explicit_repin_flag), repository-upsert-sql
 *         deleted_snapshot_dates pruning, catalog-hydration incoming CTE boolean, harvester-finalize &
 *         run-queue shards_completed / shards_failed invariants, and 001_clean_schema.sql parity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';

import {
  CANONICAL_V6_MIGRATIONS,
  getCanonicalV6Migrations,
  isAppliedMapCanonicalV6
} from '../scripts/lib/migrate-cleanup.mjs';
import { MIGRATION_CLIENT_OPTIONS, ensureDatabaseJitOff } from '../scripts/lib/migrate-jit.mjs';
import { getMigrationFiles } from '../scripts/migrate.mjs';
import { buildPostgresClientOptions } from '../src/db/client-config.mjs';
import {
  packCompactBreadcrumbs,
  unpackCompactBreadcrumbs,
  packCompactRelatedInterests,
  unpackCompactRelatedInterests,
  packCompactIdeasPivots,
  unpackCompactIdeasPivots
} from '../src/domain/taxonomy-diet.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../src/domain/taxonomy-tree.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry } from '../src/modules/keywords/trends-cache.mjs';
import { buildDomainAggregationCtes } from '../src/modules/domains/rollup-sql-builders.mjs';
import { formatDomainsLeaderboardResponse } from '../src/modules/domains/rollup-filter-format.mjs';
import { listDomainsIntelligenceFast } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-refresh-service.mjs';
import {
  domainFactsEligibleCteSql,
  queryDomainsWithDossierSet,
  queryAllowedDomainsInWorkspace
} from '../src/modules/domains/enrichment-scope-sql.mjs';
import { probeDomainsDue } from '../src/modules/fanout/fanout-due-probes.mjs';
import { querySinglePassBreakoutRadar } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { FORBIDDEN_UMP_METADATA_KEYS } from '../src/domain/pin-intelligence-meta.mjs';
import { executeUmpUpsertBatchSql } from '../src/modules/pins/repository-upsert-sql.mjs';
import { upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import { finalizeHarvestPipeline } from '../src/modules/newborn/harvester-finalize.mjs';
import { enqueueNewbornRun } from '../src/modules/newborn/run-queue.mjs';
import { buildDefaultExtractionTargetsForDb } from '../src/modules/workspaces/settings-helpers.mjs';
import { DEFAULT_PIN_GRAPH_RULES } from '../src/modules/workspaces/settings-stage1-helpers.mjs';
import {
  creatorIsPersonalSql,
  creatorNotPersonalStatusSql,
  creatorNotRemoved404StatusSql,
  creatorAttributionFlagsSql
} from '../src/modules/workspaces/entity-status-sql.mjs';
import { createMockSql, loadMigrationBytes } from './helpers/mock-harness.mjs';

function flattenFrag(frag) {
  const parts = [];
  const vals = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object' || !Array.isArray(node.strings)) return;
    parts.push(node.strings[0] || '');
    const nVals = node.values || [];
    for (let i = 0; i < nVals.length; i++) {
      const v = nVals[i];
      if (v && typeof v === 'object' && Array.isArray(v.strings)) walk(v);
      else { vals.push(v); parts.push(`$${vals.length}`); }
      parts.push(node.strings[i + 1] || '');
    }
  };
  walk(frag);
  return { sqlText: parts.join(''), flatVals: vals };
}

describe('109A. Wave 1 Dynamic Migrations, Consolidated 001 Schema & UTC/JIT Defaults', () => {
  it('discovers strictly 1 canonical 001 migration, discovers custom dirs dynamically, and defaults TimeZone=UTC + jit=off', async () => {
    assert.deepEqual(CANONICAL_V6_MIGRATIONS, [{ version: '001', name: 'clean_schema' }]);
    const onDisk = getMigrationFiles();
    assert.equal(onDisk.length, 1);
    assert.equal(onDisk[0].filename, '001_clean_schema.sql');
    for (const legacyPrefix of ['002_', '003_', '004_', '005_', '006_', '007_']) {
      assert.equal(onDisk.some((f) => f.filename.startsWith(legacyPrefix)), false, `Retired ${legacyPrefix} must be deleted`);
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-109-mig-'));
    try {
      await writeFile(path.join(tmpDir, '001_clean_schema.sql'), 'SELECT 1;\n', 'utf8');
      await writeFile(path.join(tmpDir, '002_future_feature.sql'), 'SELECT 2;\n', 'utf8');
      await writeFile(path.join(tmpDir, 'README.md'), 'ignore', 'utf8');
      const discovered = getCanonicalV6Migrations(tmpDir);
      assert.deepEqual(discovered, [
        { version: '001', name: 'clean_schema' },
        { version: '002', name: 'future_feature' }
      ]);
      const customFiles = getMigrationFiles(tmpDir);
      const customMap = new Map(customFiles.map((f) => [f.version, { version: f.version, name: f.name }]));
      assert.equal(isAppliedMapCanonicalV6(customMap, customFiles), true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    const pgOpts = buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae');
    assert.equal(pgOpts.connection.TimeZone, 'UTC');
    assert.equal(pgOpts.connection.jit, 'off');
    assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { timezone: 'Etc/UTC' } }).connection.TimeZone, 'Etc/UTC');
    assert.equal(MIGRATION_CLIENT_OPTIONS.connection.TimeZone, 'UTC');
    assert.equal(MIGRATION_CLIENT_OPTIONS.connection.jit, 'off');

    const unsafeStmts = [];
    const jitSql = Object.assign(async (strings) => {
      const q = strings.join('?');
      if (q.includes('current_database()')) return [{ db_name: 'pae"prod' }];
      return [];
    }, { unsafe: async (s) => { unsafeStmts.push(s); return []; } });
    const jitRes = await ensureDatabaseJitOff(jitSql);
    assert.deepEqual(jitRes, { sessionOff: true, databaseOff: true });
    assert.deepEqual(unsafeStmts, ['ALTER DATABASE "pae""prod" SET jit = off']);
  });

  it('verifies consolidated 001_clean_schema.sql constraints, tables, and indexes (0 redundant dropped indexes)', async () => {
    const sql001 = (await loadMigrationBytes('001_clean_schema.sql')).toString('utf8');
    for (const token of [
      'CREATE TABLE IF NOT EXISTS public.pinterest_interest_taxonomy',
      'PRIMARY KEY (country, slug)',
      'CREATE TABLE IF NOT EXISTS public.workspace_linkless_rollup',
      'CONSTRAINT chk_cp_canon_username CHECK',
      'CONSTRAINT chk_cp_no_mirror_meta CHECK',
      'last_pin_at TIMESTAMPTZ NULL',
      'last_discovery_run_at TIMESTAMPTZ NULL',
      'last_watchlist_poll_at TIMESTAMPTZ NULL',
      'CONSTRAINT chk_ww_domain_rfc_ext CHECK',
      'CONSTRAINT chk_nr_completed_shards CHECK',
      'CREATE INDEX IF NOT EXISTS idx_ww_ws_active_type',
      'CREATE INDEX IF NOT EXISTS idx_ww_entity_type_key',
      'CREATE INDEX IF NOT EXISTS idx_kspp_sig_unlinked',
      'CREATE INDEX IF NOT EXISTS idx_kspp_ws_pin'
    ]) {
      assert.ok(sql001.includes(token), `001_clean_schema.sql missing ${token}`);
    }
    const mirrorMatch = sql001.match(/CONSTRAINT chk_ump_no_mirror_meta CHECK\s*\(\s*NOT\s*\(\s*metadata\s*\?\|\s*ARRAY\[([\s\S]*?)\]/i);
    assert.ok(mirrorMatch, '001_clean_schema.sql must define chk_ump_no_mirror_meta');
    const sqlKeys = [...mirrorMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.equal(sqlKeys.length, 10);
    assert.equal(sqlKeys.includes('has_explicit_repin_flag'), true);
    for (const k of sqlKeys) {
      assert.equal(FORBIDDEN_UMP_METADATA_KEYS.includes(k), true, `Mirror key ${k} must be in FORBIDDEN_UMP_METADATA_KEYS`);
    }

    const cpMirrorMatch = sql001.match(/CONSTRAINT chk_cp_no_mirror_meta CHECK\s*\(\s*NOT\s*\(\s*metadata\s*\?\|\s*ARRAY\[([\s\S]*?)\]/i);
    assert.ok(cpMirrorMatch, '001_clean_schema.sql must define chk_cp_no_mirror_meta');
    assert.deepEqual([...cpMirrorMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]), ['last_pin_save_time', 'profile_status', 'is_personal_account', 'removed_at']);
    assert.equal(/CREATE\s+(?:UNIQUE\s+)?INDEX[^;]*\bcompetitor_profiles\b[^;]*\blast_pin_at\b/i.test(sql001), false, 'competitor_profiles.last_pin_at must have ZERO secondary index');
    assert.equal(sql001.includes('newborn_settings'), false, 'workspace_settings.newborn_settings shadow column must be removed');
    assert.equal(sql001.includes('chk_ws_settings_newborn_settings'), false);

    const pgrMatch = sql001.match(/pin_graph_rules\s+JSONB\s+NOT\s+NULL\s+DEFAULT\s+'([^']+)'::jsonb/i);
    assert.ok(pgrMatch, '001_clean_schema.sql must define pin_graph_rules JSONB default');
    assert.deepEqual(JSON.parse(pgrMatch[1]), { ...DEFAULT_PIN_GRAPH_RULES, match_mode: 'all' });

    const extMatch = sql001.match(/extraction_targets\s+JSONB\s+NOT\s+NULL\s+DEFAULT\s+'([^']+)'::jsonb/i);
    assert.ok(extMatch, '001_clean_schema.sql must define extraction_targets JSONB default');
    const extDefault = JSON.parse(extMatch[1]);
    const expectedExt = buildDefaultExtractionTargetsForDb();
    assert.deepEqual(extDefault.related_pins, { target_pins: 300 });
    assert.equal('enabled' in extDefault.related_pins, false, 'Retired related_pins.enabled must be absent from SQL default');
    for (const k of [
      'default_capsule_mode', 'taxonomy_refresh_days', 'taxonomy_annotation_cooldown_days',
      'taxonomy_unmapped_retry_days',
      'taxonomy_min_annotation_pins', 'taxonomy_scope_include_related', 'empty_annotation_retry_enabled',
      'empty_annotation_retry_days'
    ]) {
      assert.equal(extDefault[k], expectedExt[k], `extraction_targets SQL default mismatch for ${k}`);
    }
    assert.equal('taxonomy_daily_harvest_limit' in extDefault, false);
    assert.equal('taxonomy_interactive_sync_limit' in extDefault, false);
    assert.equal(extDefault.boards.max_boards_per_keyword, 5);

    const stSql = createMockSql(() => []);
    await stSql`SELECT ${creatorIsPersonalSql(stSql, { cpAlias: 'cp', handleExpr: 'ump.creator_username' })}, ${creatorNotPersonalStatusSql(stSql, 'cp')}, ${creatorNotRemoved404StatusSql(stSql, 'cp')}, ${creatorAttributionFlagsSql(stSql, { workspaceId: 1, cpAlias: 'cp', usernameExpr: 'ump.creator_username' })}`;
    const renderedStatusSql = stSql.calls[0].sql;
    assert.match(renderedStatusSql, /cp\.profile_status/i);
    assert.match(renderedStatusSql, /cp\.deleted_at/i);
    assert.match(renderedStatusSql, /creator_non_business/i);
    assert.equal(/cp\.metadata/i.test(renderedStatusSql), false, 'entity-status-sql must never inspect cp.metadata mirror keys');
  });
});

describe('109B. Lossless Taxonomy JSONB Diet & trends-cache Separation', () => {
  it('preserves >200 breadcrumbs, related_interests & ideas_pivots without truncation and reconstructs canonical /ideas/ URLs', async () => {
    const rawCrumbs = Array.from({ length: 240 }, (_, i) => ({
      name: `Crumb &amp; Node ${i}`,
      id: String(10000 + i),
      url: `https://www.pinterest.com/ideas/${`crumb-node-${i}`}/${10000 + i}/`
    }));
    rawCrumbs[5].url = 'https://www.pinterest.com/ideas/custom-alias/999005/';
    const packedBc = packCompactBreadcrumbs(rawCrumbs);
    assert.equal(packedBc.length, 240, 'Breadcrumbs must NOT truncate >200 items');
    assert.equal('url' in packedBc[0], false, 'Standard derivable URL must be omitted from compact DB JSON');
    assert.equal(packedBc[0].name, 'Crumb &amp; Node 0', 'DB pack must retain raw encoded string');
    assert.equal(packedBc[5].url, 'https://www.pinterest.com/ideas/custom-alias/999005/', 'Non-standard URL must be preserved');

    const dbUnpacked = unpackCompactBreadcrumbs(packedBc, [], { decode: false });
    assert.equal(dbUnpacked.seo_breadcrumb_links.length, 240);
    assert.equal(dbUnpacked.seo_breadcrumb_links[0].name, 'Crumb &amp; Node 0');
    assert.equal(dbUnpacked.seo_breadcrumb_links[0].url, 'https://www.pinterest.com/ideas/crumb-node-0/10000/');
    assert.equal(dbUnpacked.seo_breadcrumb_links[5].url, 'https://www.pinterest.com/ideas/custom-alias/999005/');

    const wireDecoded = normalizeTaxonomyBreadcrumbLinks(packedBc, []);
    assert.equal(wireDecoded.length, 240);
    assert.equal(wireDecoded[0].name, 'Crumb & Node 0', 'Wire helper must HTML-decode 1x');
    assert.equal(wireDecoded[0].url, 'https://www.pinterest.com/ideas/crumb-node-0/10000/');

    const rawRel = Array.from({ length: 230 }, (_, i) => ({
      name: `Related &amp; Item ${i}`,
      id: String(20000 + i),
      url: `/ideas/${`related-item-${i}`}/${20000 + i}/`
    }));
    const packedRel = packCompactRelatedInterests(rawRel);
    assert.equal(packedRel.length, 230);
    assert.equal('url' in packedRel[0], false);
    const unpackedRel = unpackCompactRelatedInterests(packedRel, { decode: true });
    assert.equal(unpackedRel.length, 230);
    assert.deepEqual(unpackedRel[0], { name: 'Related & Item 0', key: 'Related & Item 0', id: '20000', url: '/ideas/related-item-0/20000/' });

    const rawPivots = Array.from({ length: 225 }, (_, i) => ({
      pivot_display_text: `Pivot &amp; ${i}`,
      pivot_full_name: `Full Pivot &amp; ${i}`,
      pivot_url: `/ideas/${`full-pivot-${i}`}/${30000 + i}/`
    }));
    rawPivots[0].pivot_full_name = `Pivot &amp; 0`;
    rawPivots[0].pivot_url = `/ideas/${`pivot-0`}/30000/`;
    const packedPiv = packCompactIdeasPivots(rawPivots);
    assert.equal(packedPiv.length, 225);
    assert.equal('full_name' in packedPiv[0], false, 'Redundant identical full_name must be omitted');
    assert.equal(packedPiv[1].full_name, 'Full Pivot &amp; 1');
    const unpackedPiv = unpackCompactIdeasPivots(packedPiv, { decode: true });
    assert.equal(unpackedPiv.length, 225);
    assert.deepEqual(unpackedPiv[0], { label: 'Pivot & 0', full_name: 'Pivot & 0', url: '/ideas/pivot-0/30000/', id: '30000' });
    assert.deepEqual(unpackedPiv[1], { label: 'Pivot & 1', full_name: 'Full Pivot & 1', url: '/ideas/full-pivot-1/30001/', id: '30001' });

    const queryPivotInput = [{ label: 'Piv Query', full_name: 'Piv Query', url: '/ideas/piv-query/55555/?foo=bar#sec' }];
    assert.equal(packCompactIdeasPivots(queryPivotInput)[0].id, '55555');
    assert.equal(unpackCompactIdeasPivots(queryPivotInput, { decode: true })[0].id, '55555');

    await assert.rejects(() => getTrendsCacheEntry(async () => [], { cacheKind: 'interest_taxonomy', filterKey: 'fall' }), RangeError);
    await assert.rejects(() => setTrendsCacheEntry(async () => [], { cacheKind: 'interest_taxonomy', filterKey: 'fall', payload: {} }), RangeError);
  });
});

describe('109C. Linkless Rollup Split, AVG Velocity & Zero uploaded-by-user Sentinel SQL', () => {
  it('routes domainType=linkless/external/all cleanly across workspace_linkless_rollup and computes avg_velocity via AVG(GREATEST(..., 0))', async () => {
    const extSql = createMockSql(() => []);
    await listDomainsIntelligenceFast(extSql, { workspaceId: 1, domainType: 'external', allowBackgroundRefresh: false });
    assert.ok(extSql.calls[0].sql.includes('FROM domain_intelligence_rollup r'));
    assert.equal(extSql.calls[0].sql.includes('FROM workspace_linkless_rollup wlr'), false);

    const linklessOnlySql = createMockSql(() => []);
    await listDomainsIntelligenceFast(linklessOnlySql, { workspaceId: 1, domainType: 'linkless', allowBackgroundRefresh: false });
    assert.ok(linklessOnlySql.calls[0].sql.includes('FROM workspace_linkless_rollup wlr'));
    assert.equal(linklessOnlySql.calls[0].sql.includes('FROM domain_intelligence_rollup r'), false);

    const formatted = formatDomainsLeaderboardResponse([{
      workspace_id: 1, domain: 'makerblog.com', is_linkless: false,
      total_pins: 10, unique_urls: 5, pins_per_url: 2, active_serp_pins: 4, top3_pins: 1, top10_pins: 2,
      rank_11_50_pins: 2, displaced_pins: 0, best_rank: 2, avg_rank: 6.5, visibility_score: 90,
      total_saves: 2000, avg_saves: 200, total_repins: 150, daily_saves_velocity: 25, avg_velocity: 5.5,
      accounts_count: 1, sample_accounts: ['maker'], age_status: 'resolved', ad_network: 'mediavine',
      ads_txt_status: 'verified', decay_rate_pct: 0,
      total_filtered_domains: 2, external_ranked_domains: 1, global_top10_slots: 2, top5_global_slots: 2,
      baby_giants_count: 0, global_avg_multiplier: 2,
      linkless_has_row: true, linkless_total_pins: 4, linkless_active_serp_pins: 2, linkless_displaced_pins: 0,
      linkless_total_saves: 900, linkless_total_repins: 80, linkless_daily_saves_velocity: 11,
      linkless_avg_velocity: 3.25, linkless_top10_slots: 1, linkless_unique_keywords: 2, linkless_unique_boards: 3
    }], { page: 1, limit: 25 });
    assert.equal(formatted.overview.total_domains, 1);
    assert.deepEqual(formatted.linkless_summary, {
      total_pins: 4, active_serp_pins: 2, displaced_pins: 0, total_saves: 900, total_repins: 80,
      daily_saves_velocity: 11, avg_velocity: 3.25, top10_slots: 1, unique_keywords: 2, unique_boards: 3
    });

    const { sqlText } = flattenFrag(buildDomainAggregationCtes({ workspaceId: 1, referenceTime: '2026-12-01T00:00:00Z', forRollupRefresh: true }));
    assert.match(sqlText, /AVG\(GREATEST\(dp\.velocity,\s*0\)\)\s+FILTER\s*\(WHERE dp\.velocity IS NOT NULL\)/i);
    assert.equal(sqlText.includes("THEN 'uploaded by user'"), false);

    const refSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1 }];
      if (/INSERT INTO domain_intelligence_rollup/i.test(q)) return [{ domain: 'makerblog.com' }];
      return [];
    });
    const refRes = await refreshDomainIntelligenceRollup(refSql, { workspaceId: 1 });
    assert.equal(refRes.success, true);
    const refExec = refSql.calls.find((c) => /INSERT INTO workspace_linkless_rollup/i.test(c.sql));
    assert.ok(refExec, 'refreshDomainIntelligenceRollup must materialize workspace_linkless_rollup');
    assert.match(refExec.sql, /WHERE e\.is_linkless = FALSE AND e\.domain IS NOT NULL/i);

    const checkSql = createMockSql(() => []);
    await probeDomainsDue(checkSql, { workspaceId: 1 });
    await queryDomainsWithDossierSet(checkSql, 1, ['makerblog.com']);
    await queryAllowedDomainsInWorkspace(checkSql, ['makerblog.com'], 1);
    await querySinglePassBreakoutRadar(checkSql, { wid: 1, folderIdNum: null, windowParam: '24h' });
    const elig = domainFactsEligibleCteSql(checkSql, 'makerblog.com', { workspaceId: 1 });
    assert.equal(/domain\s*<>\s*'uploaded by user'/i.test(elig.text), false);
    for (const c of checkSql.calls) {
      assert.equal(c.values.includes('uploaded by user'), false);
      assert.equal(/domain\s*<>\s*'uploaded by user'|THEN\s+'uploaded by user'/i.test(c.sql), false);
    }
  });
});

describe('109D. Write-Path Purity, Hydration CTE & Harvester Telemetry Counters', () => {
  it('enforces 25 FORBIDDEN_UMP_METADATA_KEYS, repository-upsert-sql deleted_snapshot_dates prune & catalog-hydration boolean CTE', async () => {
    assert.equal(FORBIDDEN_UMP_METADATA_KEYS.length, 25);
    assert.equal(FORBIDDEN_UMP_METADATA_KEYS.includes('has_explicit_repin_flag'), true);

    const liveSql = createMockSql(() => []);
    await executeUmpUpsertBatchSql(liveSql, [{ pin_id: '123456789012', save_count: 10, _source: 'PinResource' }], { isLiveSync: true });
    const liveCall = liveSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(liveCall && liveCall.sql.includes("'has_explicit_repin_flag'"));
    assert.match(liveCall.sql, /deleted_snapshot_dates/);

    const hydSql = createMockSql((q) => (q.includes('INSERT INTO universal_master_pins') ? [{ cnt: 1, clean_ids: ['123456789012'] }] : []));
    await upsertMasterCatalogNonDestructiveTx(hydSql, [{
      pin_id: '123456789012', has_explicit_repin_flag: true, is_repin: false, save_count: 15, is_hydrated: true
    }]);
    const hydCall = hydSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.match(hydCall.sql, /has_explicit_repin_flag boolean/i);
    assert.match(hydCall.sql, /EXISTS \(SELECT 1 FROM incoming inc WHERE inc\.pin_id = EXCLUDED\.pin_id AND inc\.has_explicit_repin_flag IS TRUE\)/i);
  });

  it('updates shards_completed & shards_failed idempotently in harvester-finalize and run-queue finally sweep', async () => {
    const shardSql = createMockSql(() => []);
    await finalizeHarvestPipeline({
      sql: shardSql,
      router: { effectiveMode: 'guest', getRedactedTelemetry: () => ({}) },
      settings: { automation: { auto_track_enabled: false } },
      wsSettings: { pin_graph_rules: {} },
      folderPinGraphRules: {},
      wid: 1, runRowId: 44, numericFolderId: 12, numericClusterId: null, runType: 'discovery',
      nowMs: Date.now(), signal: null, isShardMode: true, numericShardIndex: 0, numericShardTotal: 3,
      cleanSeeds: ['autumn decor'], resolveRootPin: false, maxAge: 180, minRepinsGate: 0, minSavesGate: 0,
      funnel: { scrolled_pins: 10, matched_repins: 2, hydrated_pins: 2 },
      state: { cancelledTriggered: false, salvageTriggered: false, snowballHopsExecuted: 0, dbPreHydratedCount: 0, runIdeaPage: null },
      surfacesExecuted: ['search'], surfaceDiagnostics: {}, discoveredTrends: [], freshBoardsDiscovered: [],
      verifiedQualified: [], discardedInMemoryCount: 0, autoWatchlistedCount: 0
    });
    const shardUpd = shardSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.ok(shardUpd);
    assert.match(shardUpd.sql, /shards_completed\s*=/i);
    assert.match(shardUpd.sql, /shards_failed\s*=/i);

    const queueSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Test', metadata: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 99, status: 'queued', created_at: new Date().toISOString() }];
      return [];
    });
    const enq = await enqueueNewbornRun(queueSql, {
      workspaceId: 1, folderId: 12, seedQueries: ['autumn porch'],
      workerExecutor: async () => ({ status: 'completed' })
    });
    assert.equal(enq.queued, true);
    await new Promise((r) => setTimeout(r, 30));
    const sweep = queueSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql) && /shards_completed/i.test(c.sql));
    assert.ok(sweep, 'run-queue finally sweep must reconcile shards_completed & shards_failed');
    assert.match(sweep.sql, /shards_failed\s*=/i);
  });
});
